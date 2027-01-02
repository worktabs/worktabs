# Usage

**English** | [日本語](ja/usage.md)

Pick a worktree in the sidebar on the left, and its VS Code (code-server) opens as a tab on the right. A map of the window, with what you can do in each part, is in [features.md](features.md). Adding and removing worktrees is in [worktrees.md](worktrees.md). See [WSL repositories](wsl.md) for direct access and [SSH repositories](ssh.md) for Linux or WSL over SSH.

## Sidebar

Claude Code, Codex, and [Antigravity](extensions.md#google-antigravity) conversations share the state badges and the working and waiting counters. Codex approval, permission, and user-input requests count as waiting. Clicking a Codex conversation row, a notification, or the next-waiting control switches the Codex chat sidebar to that thread, without opening an editor tab. Background completion and errors send notifications and leave an unread result. Closing, suspending, or restarting a tab warns when an agent is working or waiting.

Choose **Projects** or **Sessions** above the sidebar filter. Worktabs remembers the view. Switching leaves Chat, Code or GitHub in place.

To start a conversation in **Sessions**, choose **New chat**. You can do this even when the list is empty. In **Select a project**, choose a repository or folder. The icons match **Projects**, with a GitHub, GitLab, or Bitbucket logo for known hosts, a book for other repositories, and a folder for non-Git folders. Only the first nonempty group starts expanded. Type to search all groups, including collapsed ones.

- **Active** lists projects with conversations in open tabs, regardless of age. Each repository appears once, even if several worktrees have conversations.
- **Used in the last 7 days** lists other projects where you sent a prompt or used a tab within the past seven days. Projects with prompts in that period come first, newest prompt first.
- **Other projects** lists the rest by name, including projects you last used more than seven days ago.

You can also choose **Open folder…** to browse. If the repository has several worktrees, choose the one you want. Worktabs opens a blank chat with the tab's agent and keeps **Sessions** selected. Nothing is sent until you submit a message.

The picker has its own filter. Press Escape to cancel without changing the current conversation or your session filters.

Cards about updates, new WSL distros and extensions that could not be installed float just above the agent usage at the bottom of the sidebar (at the very bottom without usage). They cover the last rows of the tree or the session list instead of pushing the rows down, so a card that appears, changes or closes does not move what you are looking at. Scroll to the end of the list to bring its last rows out from under the cards.

**Sessions** groups conversations across open tabs by the local date of your last prompt, newest first. Sending a prompt or follow-up moves the conversation to the top. When you start a new Codex chat, **Sessions** uses the start time to show it under **Today** until Codex reports the first prompt. Opening a conversation, reading a result and changes in agent activity leave the order alone. Each card shows the repository or folder, branch, agent and state. As in **Projects**, a lock beside the repository name marks a private GitHub repository and a building marks an internal one. For a conversation that Projects lists under [the worktree it works in](#the-worktree-a-conversation-works-in), the branch is that worktree's. Subagents stay with their parent.

**Needs attention** provides shortcuts to pending questions and approvals. Each conversation keeps its place in the list and counts once. Click a shortcut or card to open it.

To archive an idle, done or failed conversation, hover over its card or focus it with the keyboard and choose **Archive (take off the list)**. Archiving in either **Sessions** or **Projects** removes the conversation from both views and **Activity**. The change stays in Worktabs. Sending another prompt from the extension brings the conversation back.

**Today** and **Past 7 days** (yesterday through seven days ago) start expanded. Expand **Past 30 days** for days 8–30 or a month for earlier conversations. **Date unknown** comes last for conversations saved without a prompt time. Collapsed headings show the conversation count and any waiting, working or unread counts.

Click state counts above the list to show only those states. You can pick several, and clicking a count again takes it off. **Clear the state filters** (×) at the end of the row turns them all off and leaves the search text. Search and filters reveal matches in collapsed groups. Clearing them restores your groups.

The refresh and add buttons next to the filter act on the repository list, so only **Projects** shows them.

Projects, Sessions and Activity use the same conversation state and timing. In Projects, hover over a conversation for details. Sessions and Activity show those details beside the conversation. A question or approval comes first, even when a tool is running. A parent shows its active subagents. The elapsed time measures time in the state. The progress line shows when work was last observed. After ten quiet minutes, **Possible stall** is a hint to check the chat. The working ring stops and turns into a dashed ring in the warning color, and it turns again when work resumes. The conversation still counts as working. The details tell a parent's subagents apart: active ones, ones not responding for ten minutes, and ones whose failure Claude reported. When the parent's turn has ended and only subagents nobody has heard from are left, the row shows the parent's result with a dashed "?" chip and their number, and says their success or failure is unknown. Hover over the row and click × to dismiss them. This stops nothing and changes no history, and closing or suspending the tab still warns that they may stop. A subagent that is heard from again shows again. Opening a result clears the unread mark and keeps the last outcome.

**Projects** shows a tree of owners → repositories → worktrees → conversations.

When another window is in front, one click on a row brings the Worktabs window to the front and also does what the row does (such as switching tabs). The same holds on macOS, and one click also works in the VS Code of a tab ([architecture.md](architecture.md#rebuilding-the-sidebar)).

### Sections

The tree has three sections.

- **Open repositories**: repositories with open tabs, and "Other folders", under their owners (see "[Owners](#owners)" below). With no tabs, the whole section is hidden.
- **Other repositories**: the remaining repositories, under their owners. With no repository and no tab at all (for example, without ghq), it says how to add one.
- **Repositories not cloned**: GitHub repositories of your account and of the orgs you belong to that are not cloned yet (see "[Repositories not cloned](#repositories-not-cloned)" below). Without gh, or when gh is not signed in, the whole section is hidden.

Section headings work like this.

- Click a heading to collapse its section. A collapsed "Open repositories" heading shows the badge of the most urgent state among the open tabs. Opening a worktree from the sidebar expands "Open repositories". While you type in the filter, matches are shown even in a collapsed section.
- "Repositories not cloned" starts collapsed, because with many entries it would make the list of repositories you use every day long. Its heading shows the number of repositories.
- When you scroll, a section heading stays at the top of its section.
- When you last used a tab of each repository, and when you last sent a prompt in it, are recorded in `tabs.json` in the data folder. The sections do not use these times for their order.

### Owners

In "Open repositories" and "Other repositories", the repositories are under a row for their owner, as in "[Repositories not cloned](#repositories-not-cloned)". The rows of an owner's repositories are indented to the position of the owner's name. A section shows its owner rows even when it has only one owner.

- The owner comes from the repository's remote (origin, or the first remote if there is no origin): its host and owner on GitHub, GitLab (the group with its subgroups, such as `group/sub`), or Bitbucket. For a GitHub repository renamed or moved to another owner, it is the owner GitHub has it under now.
  - On other hosts, Worktabs reads the owner from a remote with exactly two path components, such as `git@forge.example:team/app.git`.
  - While the remote has not been read yet, or when the address gives no owner, the owner comes from the folder when it follows the ghq layout (`<root>/<host>/<owner>/<name>`, where the name three levels up looks like a host name, such as `github.com`).
  - So a folder outside ghq, such as `C:\project\novel-writing`, shows under the owner of its remote (`sunsetoftanahlot` for `github.com/sunsetoftanahlot/novel-writing`), not under "project".
  - Repositories with neither, folders that are not git, and "Other folders" go under "Local", at the end of their section.
- Owners are ordered as in "Repositories not cloned": the accounts gh is signed in to first (github.com before other hosts), then the other owners by name. Under an owner, the repositories are ordered by name, with "Other folders" last. Name order does not move when you switch tabs.
  - Which owners are your own accounts comes from the repositories read for "Repositories not cloned". With the `unclonedRepos` setting off, all owners are ordered by name.
- Windows and WSL repositories of one owner share one owner row. Each WSL repository row keeps its "WSL" tag.
- An owner row shows a person icon (your own account) or an organization icon (any other owner), the owner's name, and the number of its repositories in the section. For an owner on a host other than github.com, the host appears next to the name. Repository rows do not show their owner.
- Click an owner row to collapse it. Owners start expanded. Each section remembers which of its owners you collapsed, apart from the other section.
  - A collapsed owner row shows the badge of the most urgent state among the open tabs of its repositories.
  - When a tab first opens in a repository, its owner in "Open repositories" expands, so the tab shows. A repository you just cloned expands its owner in "Other repositories".
- This is always on; there is no setting for it. These owner rows have no right-click menu ("Hide this owner" is only for "Repositories not cloned").

### Repositories

The list shows repositories from ghq (including inside the WSL distros you choose, [wsl.md](wsl.md)), repositories you added by hand, and the repositories of open tabs.

Without ghq, the app finds the repositories under ghq's roots itself, so that they appear without installing ghq:

- The roots are found the way ghq finds them: `GHQ_ROOT` (several separated by `;` on Windows and `:` on macOS and Linux, the first is primary), otherwise every `ghq.root` in git's settings (the last is primary), otherwise `~/ghq`. Folders named by `ghq.<url>.root` are read too.
- A folder counts as a repository when it has `.git`, `.svn`, `.hg`, `_darcs`, `.bzr`, `.fslckout`, or `_FOSSIL_`, as in ghq. The app does not look inside a repository, so GitLab subgroups (`<host>/<group>/<subgroup>/<name>`) are found too. It looks at most 6 folders deep under a root.
- With ghq installed, the list still comes from `ghq list`, so nothing changes for ghq users.
- Inside WSL and on SSH hosts, the same is done without ghq by a script the app passes to `sh` each time ([wsl.md](wsl.md), [ssh.md](ssh.md)).
- When a WSL distro is installed that you have not chosen, a card at the bottom of the sidebar asks whether to scan it ([wsl.md](wsl.md#opening-them)).
- Choose where the list comes from in **Settings > Locations** ([below](#choosing-the-sources)).


- The list is kept in `repos.json` in the data folder. On start, the app first shows the previous list, reloads it in the background, and replaces it when done. While it reloads, the circular arrow at the top spins. Worktree rows of expanded repositories also show the previous ones first.
  - Only on the first start, when there is no `repos.json`, the list appears after it is loaded.
  - If Worktabs cannot save a repository location, choose **Retry** to save it again. A completed clone stays on disk. Retrying only saves its location. If you cancel, use **Add repository…** later and select the existing folder.
  - The list is reloaded on start, when you press the circular arrow, and after "Add repository…". A repository you add appears at once, without waiting for the reload. The list is not reloaded when the window comes to the front, because that would start a stopped WSL each time.
  - For a source that could not be reloaded (such as WSL not answering in time), the previous repositories are kept. The reason is written as one line to `logs\repos.log` in the data folder.

- When you open a tab, its repository moves to "Open repositories", under the same owner, and expands. When its last tab closes, it moves to "Other repositories" and collapses.
  - Repositories in "Other repositories" also start collapsed when the app starts, so that section shows one row per repository. Click one to show its worktrees. It stays expanded until the app quits or you click it again.
- When collapsed, the repository row shows the badge of the most urgent state among its open tabs.
- Before the name, an icon shows where the remote (origin, or the first remote if there is no origin) is hosted.

  | Icon | Remote |
  | --- | --- |
  | GitHub, GitLab, or Bitbucket logo | That service. GitHub includes Enterprise; GitLab and Bitbucket include in-house servers whose host starts with `gitlab.` or `bitbucket.` |
  | Book | Other remotes (Gitea, in-house Git servers, paths, and so on) and repositories with no remote. This also shows before the remote is read (on the first start) |
  | Folder | Folders that are not git, and "Other folders" |

  - Hover to see a name such as `GitLab` or `No remote`.
  - The main process reads the remote of every repository in the list and keeps it in `repos.json`. It reads the remote when a repository first appears in the list and when you press the circular arrow (which hosts count as which service is in [architecture.md](architecture.md#github-buttons)).
- A repository whose remote is GitHub shows its GitHub visibility as an icon next to the name: a lock for private, a building for internal (visible to members of the Enterprise). Public shows nothing. Hover to see text such as "GitHub: Private", also for public.
  - The visibility is asked from GitHub with gh each time the list is reloaded, and kept in `repos.json`. On the next start, the previous value shows before the answer arrives.
  - Without gh, when gh is not signed in, or for repositories you cannot see (deleted, no permission), nothing shows.
- A repository with PRs of your own that are approved but not merged yet shows a red dot at the top right of the icon at the left of its row (the GitHub logo). It shows even when the row is collapsed, and even when you have no worktree for the PR's branch. The row does not get wider.
  - Hover over the row's name to see which PRs: "PRs approved but not merged:", then the number and title of each. They also appear under the GitHub buttons that come up when you hover over the icon. Press one to open that PR (see "[GitHub pages](#github-pages)" below).
  - Whether a PR is approved follows GitHub's decision (for branches that require reviews). In a repository that does not require reviews, a PR is approved when the latest reviews of the people who can write to the repository include an approval and no request for changes. Draft PRs and PRs in archived repositories do not show.
  - PRs by other people (such as one you made a worktree from for a review) do not show. Their authors are the ones who merge them.
  - The PRs are read again after the list is reloaded, every 5 minutes, when the Worktabs window comes to the front (if 1 minute has passed since the last read), and after Claude pushes or merges (`git push`, `gh pr merge`, and so on). People approve PRs on GitHub, and the app is not told about it. In an expanded repository, a PR that its worktree row finds merged or closed goes away at once.
  - For repositories in WSL, the PRs are read again only while the distribution is running, except after the list is reloaded. This keeps a stopped WSL from starting.
  - This works only for repositories on GitHub. MRs and PRs on GitLab and Bitbucket are not read. Without gh, or when gh is not signed in, nothing shows.
- Click to show the list of worktrees (`git worktree list`). The list is reloaded when you expand it, when the Worktabs window comes to the front, and when Claude finishes its work. Worktrees made outside the app show up this way too.
  - When git cannot read the list (for example, while WSL is slow to start), the worktrees read before stay, and what git said shows below them. A long message wraps to the sidebar's width, so the list does not scroll sideways.
- Worktree rows are indented to the position of the repository name. Conversation rows are indented to the position of the worktree name.
  - There is no expand/collapse marker (▸). A row is expanded when indented rows appear right below it. The width of a marker column goes to the name instead.
- Folders opened outside a git repository are grouped under "Other folders".
- When Worktabs reopens a WSL tab, it shows the tab under its last known repository while Git checks the folder. If Git fails to answer, the tab stays there. Use **Refresh the repository list** to retry after WSL starts. If the folder is no longer in Git, close the tab and open the folder again to forget its previous group.
- A folder in the ghq list that is not git (such as an SVN checkout) has no worktrees. Expanding it shows just that folder as one row, and clicking opens it as a tab. The "＋" and GitHub buttons do not appear (the "Close all tabs" button below appears if a tab is open). Tabs opened inside that folder appear under that row, not under "Other folders".
- The "＋" that appears on hover, or "Add worktree…" in the right-click menu, opens the dialog for adding a worktree. Claude can also pick the branch name from a GitHub issue or a task ([worktrees.md](worktrees.md)).
- A row with open tabs (including "Other folders" and rows of folders that are not git) shows a "Close all tabs" button on hover, with the same icon as VS Code's "Close All". Press it to close all the tabs of that row at once, including tabs hidden because the row is collapsed or filtered out. "Close all tabs" in the right-click menu does the same.
  - If any of the tabs have Claude working or waiting for approval, or have unsaved files, or do not answer when the app checks for them, the app lists them and asks once (the same as the confirmation on exit). If none do, it closes them without asking.
  - When the tab in front is also closed, the app moves to a tab outside that row: the next one in tab order (the order of Ctrl+Alt+PageDown), else the previous one. If there is none, no tab is shown. Tabs being closed are not brought to the front on the way, so suspended tabs are not started.
  - For SSH tabs that [keep running after a disconnect](ssh.md#keep-jobs-running-after-disconnect), the app stops each editor on the host first, one after another. The first stop that fails or cannot be confirmed ends the operation. Tabs whose editor stopped close. The failed tab, the tabs after it and the row's other tabs stay open. A message names the failed, closed and untouched tabs. Press the button again to continue with the tabs that are left. A tab that starts again in the meantime, also because you selected it while it was stopped, stays open.
  - A closed tab returns to the screen it had before closing when you reopen it, the same as when closed with ×.
  - When a row has no tabs left, it moves to "Other repositories" and collapses, and the row below moves up into its place. So that you do not go on to close the tabs of that row too, clicks on the tree are ignored while closing and for 0.6 seconds after (including the second click of a double click).
  - The button appears to the left of "＋", with a small gap. The "＋" at the right end of an expanded row stays in place.

#### Choosing the sources

Open Settings with the gear and choose **Locations**. The page writes `repoSources`, `ignoredRepoSources` and the lists below them in the [settings file](config.md#settings-file) when you press **Save**, so what you choose there is also in the file, and entries you wrote by hand keep working. The sidebar shows the change without a restart.

- **This PC** (Windows) or **This Mac** lists the roots read here, as found above, with how many listed repositories are under each. "New clones go here" marks the primary root. The checkbox turns the `"ghq"` source on or off.
  - **Add a root…** picks a folder, shows the command, and runs `git config --global --add ghq.root <folder>` when you choose **Add root**. The new root becomes the primary one, so new clones go there. The other roots are still read, and nothing is moved. When no `ghq.root` was set yet, ghq read `~/ghq`; if that folder exists, it is added to `ghq.root` first, so its repositories stay listed. git writes the new value into the `[ghq]` section of `~/.gitconfig`. If a file included after that section also sets `ghq.root`, that one stays primary, and the page names the file to change. A root already listed in git's global settings is taken out first (git 2.37 or later), so that it is not listed twice; with an older git it is added again, which ghq reads the same way.
  - While `GHQ_ROOT` is set, it replaces `ghq.root`, so **Add a root…** is turned off. Change the variable instead.
- **WSL distributions** (Windows only) lists the installed distros and those named in the settings but no longer installed. A checked distro is read. Unchecking one adds it to `ignoredRepoSources`, so the sidebar card does not ask about it again; this is also how a "Don't scan" answer is undone. A new distro you leave alone stays unanswered, and the card still asks about it. The roots inside each distro are not shown, so that opening the page does not start WSL.
- **SSH hosts** lists the `Host` entries of `~/.ssh/config` without wildcards, following `Include`, and the hosts already in `repoSources`. Only checked hosts are connected to ([ssh.md](ssh.md#add-repositories)). Opening the page does not connect to any host.
- Entries of `repoSources` that Worktabs does not understand (a mistyped alias, say) are shown in a warning strip and kept in the file as they are.
- **Repositories added by hand** lists the `repos` setting: what **＋ > Add repository…** added, and folders cloned outside the roots. **Add…** picks a folder and adds its repository at once, as **Add repository…** does. **Remove from list** takes one out of the list; it stays on the page, struck through, with **Undo** until you press **Save**. The folder is not touched, and a repository that is also under a root or another source stays in the sidebar.
- **GitHub** holds the settings of [Repositories not cloned](#repositories-not-cloned):
  - **Show repositories not cloned** turns the section on or off (`unclonedRepos`). When off, gh is not asked for the repositories of your accounts.
  - **Hidden owners** lists the owners hidden with "Hide this owner" (`hiddenGithubOwners`). **Show** brings one back; like a removed repository, it can be undone until **Save**.
  - **GitHub Enterprise Server hosts** lists the extra hosts treated as GitHub (`githubHosts`). Type a host name such as `git.example.co.jp` and choose **Add**, or **Remove** one. Only GitHub Enterprise Server hosts gh is not signed in to need an entry. After **Save**, the remotes of the listed repositories are read again.

### Repositories not cloned

This lists the repositories you own (including your forks) and the repositories of the orgs you belong to, in the GitHub account gh is signed in to (GitHub Enterprise included), that are not cloned yet. When you start work on a new PC, or come back to a repository you have not touched for a while, you can clone it from here instead of running `ghq get` in a terminal.

- Not shown: repositories already cloned (in either Windows or WSL), archived repositories, and other people's repositories where you are only a collaborator.
  - Whether a repository is cloned is checked by comparing with the remote URLs of the repositories in the list, ignoring case. Repositories that were renamed or moved to another owner are compared by the current URL GitHub returns, so they do not show here.
  - A repository whose remote has not been read yet (such as one just cloned outside the app) also counts as cloned if its folder follows the ghq layout (`.../<host>/<owner>/<name>`).
- Each time the list is reloaded (on start, with the circular arrow, after "Add repository…"), the app asks GitHub with gh after it has read the remotes. Even on the first start, a cloned repository never shows here, not even for a moment.
  - The result is kept in `repos.json` in the data folder. On the next start, the previous result shows before the answer arrives. For a host that could not be asked, the previous result is kept.
- Under each owner row, the rows of that owner's repositories are indented to the position of the owner's name.
  - Owner rows put your own account first, then orgs by name. Each shows a person or organization icon, the name, and the number of repositories not cloned. For owners on a host other than github.com, the host appears next to the name.
  - Your own account starts expanded and orgs start collapsed (a large org can have hundreds of repositories). The expanded state is remembered.
  - Right-click an owner row for "Open on GitHub" and "Hide this owner". Hidden owners go into the `hiddenGithubOwners` setting. To show one again, choose **Show** under "Hidden owners" in [Settings > Locations](#choosing-the-sources).
- A repository row shows the GitHub logo, the name, and the visibility icon (a lock for private, a building for internal). Rows are ordered by last push.
  - Hover to see the URL, the description, whether it is a fork, and the date of the last push.
  - Clone with the button that appears on hover (a down arrow), or "Clone" in the right-click menu. The right-click menu also has "Open on GitHub" and "Copy URL".
- How it clones:
  - If ghq is available (`ghq root` works), it clones with `ghq get`. ghq decides where.
  - Without ghq, it clones with `git clone` into ghq's layout, `<root>/<host>/<owner>/<name>`, under the root ghq would use: the primary root, or the root `ghq.<url>.root` names for that address (`git config --get-urlmatch ghq.root <url>`, as ghq does). If no root is set yet at that place (neither `GHQ_ROOT` nor `ghq.root`), a dialog asks for one first (see "[Root dialog](#root-dialog)" below). After that, clones go there without asking.
  - If a git repository is already in that folder, it is added to the list as it is, as `ghq get` says "exists". Any other folder there stops the clone.
  - A repository whose remote is already a listed repository's is not cloned again. A dialog says where it is.
  - Whether to use https or SSH follows the gh setting (`gh config get git_protocol`, which you chose in `gh auth login`), the same as `gh repo clone`. For SSH it uses `ghq get -p` or `git@<host>:<owner>/<name>.git`.
  - On Windows, you can also clone into a WSL distro. Pressing the button opens a menu to choose the destination from "Windows" and "WSL: <distro name>" ([wsl.md](wsl.md#cloning)). If Windows is the only choice, there is no menu and cloning starts at once. On macOS, cloning also starts at once.
- While cloning, the row shows "Cloning…" and no button. Large repositories exist, so it waits up to 10 minutes.
- When done, the repository moves to "Other repositories" and expands to show its primary row.
  - On Windows or macOS, when the `repoSources` setting does not have `"ghq"`, the folder is added to the `repos` setting (the same as "Add repository…"). Without ghq, `"ghq"` reads the clone from the roots.
  - Cloning into a WSL distro that you have not chosen chooses it in `repoSources`, so the repository keeps showing ([wsl.md](wsl.md#cloning)).
- On failure, a dialog shows the output of ghq or git.
  - When https authentication fails, the dialog also shows how to give git your GitHub credentials (Git Credential Manager or `gh auth setup-git`). Signing in to gh and git credentials are separate.
  - When the SSH key is rejected or the host key has not been accepted, the dialog tells you to run `ssh -T git@github.com` once in a terminal. The app has no place to ask whether to accept a host key.

#### Root dialog

Without ghq, the first clone at a place (Windows, macOS, or a WSL distro) asks for the root to keep repositories under. It is asked only once per place.

- The field holds the root. It starts with `~/ghq` of that place (ghq's default).
- Below the field, the line says where the repository will go (`<root>/<host>/<owner>/<name>`), and the next line shows the command that saves the root.
- Below that, the roots of the repositories in the list that follow ghq's layout are shown, the root with the most repositories first, and `~/ghq` ("New" when it has none). Without such a root, there is no list. Press one to put it into the field. You can also pick a folder with "Browse…".
- The root must be at the place you clone into. For a WSL distro, that is a folder in it (`\\wsl.localhost\<distro>\...`) or a folder on a Windows drive, which the distro sees under `/mnt` (`C:\repos` is saved as `/mnt/c/repos`). For Windows, it is a Windows folder.
- "Save and clone" makes the folder, runs `git config --global --add ghq.root <root>` there (git inside WSL for a distro), and then clones. If the folder cannot be made or git cannot save the setting, the dialog shows why, and nothing is cloned.
- The root is kept in git's settings, not in Worktabs' own, so ghq uses the same root if you install it later. To change the root later, add another `ghq.root` (the last one is primary). Repositories under the old root stay in the list.
- Repositories you cloned before are not moved, and those in the `repos` setting keep showing.
- Enter clones, Esc cancels. The dialog closes when cloning starts.

### Clone by URL

"Clone repository…" in the "＋" menu at the top of the sidebar clones any repository by its URL, on any host, not only your own on GitHub.

- The URL can be `https://<host>/<owner>/<name>`, `ssh://[user@]<host>[:port]/<owner>/<name>`, or `git@<host>:<owner>/<name>`, with or without `.git`. `owner/name` alone is not taken. A URL with a password or token in it is refused, because git would keep it in the clone's settings.
  - A page of a repository on GitHub (`.../tree/main`, `.../pull/1`) clones the repository. On GitLab, the part from `/-/` on is left out.
- It clones over the protocol the URL names (https or SSH), not the one gh is set up for.
- "Clone to" chooses the place: "Windows" or "WSL: <distro>" on Windows ([wsl.md](wsl.md#cloning)). On macOS, and on Windows without WSL, there is no choice.
- Below it, the dialog says where the repository will go, as ghq puts it: `<root>/<host>/<path>`. A GitLab subgroup nests (`<root>/gitlab.com/<group>/<subgroup>/<name>`). The host is written without its port.
  - With ghq at that place, it runs `ghq get <URL>` (without `-p`, so ghq keeps the URL's protocol).
  - Without ghq, it runs `git clone` into that folder. If no root is set at that place yet, the [root dialog](#root-dialog)'s field, choices, and command come up in the same dialog, and "Save and clone" saves the root first. A repository more than five folders below the host (deep GitLab subgroups) is also added to the `repos` setting, because the scan without ghq does not look that deep.
- If a repository in the list already has that remote, the dialog says where it is, and "Show in list" shows that repository in the sidebar instead of cloning. An SSH host from `~/.ssh/config` (`git@github-work:...`) counts as the host it stands for. A repository whose remote is not read yet counts when its folder ends with `<host>/<path>`.
- The dialog stays up while the repository is cloned, with a progress bar. "Close" closes it and the clone goes on. When the clone is done, the repository shows in "Other repositories". Cloning into a WSL distro that you have not chosen chooses it, as in "[Repositories not cloned](#repositories-not-cloned)". On failure, a dialog shows the output of ghq or git. The hints about GitHub credentials show only for a repository on GitHub.
- Cloning onto an SSH host is not offered.

### Worktrees

A house icon marks the main worktree, the repository folder itself. Its row shows the current branch or `HEAD` when detached. You can still search for `primary`.

Other worktrees show the folder name followed by the branch name.

- A folder named `<repository name>-<name>` next to the repository shows only `<name>` (`feat-x` for `worktabs-feat-x`).
- When the folder name is the same as the branch name (including with `/` changed to `-`), the branch name is not shown, because worktrees added from the sidebar are named after the branch (`feat-x` for `feat/x`). Hover over the row to see the branch name.
- Click to open it as a tab (code-server starts in about 1 second). If it is already open, the app switches to that tab.
- During first-start downloads or extension installation, tabs show "Preparing code-server and extensions…" and wait for preparation to finish. While code-server downloads and extracts, the page without tabs shows a bar that fills as each goes. You can switch or close them while waiting. Saved tabs remain available if you open a new one during preparation. If preparation fails, the tab shows the error; correct the problem and restart Worktabs.
- An open worktree has a badge. Close it with × or a middle click. Right-click for the tab menu (see "Tabs" below). Right-click a worktree that is not open for: open, open in Explorer (open in Finder on macOS), the PR for this branch, copy path, and delete.
- Hover over the row of a worktree that is not open to see a trash button at the right end (where × is for an open one). Press it for the same confirmation as "Remove worktree…" in the right-click menu ([worktrees.md](worktrees.md#removing)). It does not appear for primary, locked worktrees, or open worktrees. For a worktree whose PR is merged and whose branch head is the same as the last commit of the PR, it shows without hovering.
- **● 3** means three uncommitted files, including staged changes and untracked files. **↑ 2** means two commits that Git cannot find on any remote-tracking branch. Worktabs reads local Git data without fetching. It hides zero counts and omits the arrow when there is no remote.
- Hover over the row for exact counts, including when a count shows as **99+** or space is tight. Worktabs updates counts and branch names when you expand the repository, refresh the list or bring Worktabs to the front. It also updates them when Claude finishes its work.
- A worktree made from a GitHub issue shows the issue number, such as `#20`, next to the branch name. Hover to see the title; press to open the issue on GitHub ([worktrees.md](worktrees.md#after-creating)).
- When the branch has a PR, the PR icon and number appear. Rows without a PR (including the row of the default branch) show the CI result of the HEAD commit (see "[PRs and CI](#prs-and-ci)" below).

### Conversations

Projects lists each top-level conversation under its worktree. A conversation opened on the main worktree can move under [the worktree it works in](#the-worktree-a-conversation-works-in). Subagents have no rows in Projects and do not match its filter. A count such as **+2** beside the parent title includes nested and completed subagents, just as in Sessions. The orange starburst identifies Claude Code and the blue cloud identifies Codex. An A identifies Antigravity. The 16 px marks follow the conversation provider, including when it differs from the tab default. The usage footer and the Dashboard use the same marks.

The **Home** button sits above the right edge of the sidebar. **Chat**, **Code** and **GitHub** start at the divider. Use the waiting and working counts beside Settings to cycle through matching conversations. Narrow windows show icons with tooltips.

The provider icon leads each conversation. Its state sits on the right. Guides connect worktrees to their conversations. Narrow sidebars keep the name, status shape and PR controls in view. Hover for details that no longer fit. Until it has a title, it shows the last prompt you sent. Hover to read the provider name, state, and, for a named conversation, the last prompt. The row's accessible label includes the same information. The filter searches both the title and prompt. Worktabs keeps the last prompt in memory. The next save omits prompts from older tab files too. After a restart, an untitled row shows the provider and the last eight characters of its ID until the provider supplies a title or prompt.

Claude rows keep the session ID, titles and working folder. A Claude row stays when its claude ends (its editor tab closed, or `/clear` in its panel), as an idle row. After a restart, and after a tab is suspended or restarted for an update, the rows of the open tabs come back idle, and no claude runs until you click one. Clicking it resumes the conversation in the tab's chat. Only conversations that get a row while they run are kept (a prompt was sent, or one was resumed from history); the conversation contents remain in Claude Code's own storage.

Codex rows keep the thread ID, last turn ID, title and working folder. After a restart, rows for restored Worktabs tabs come back idle. Suspending a tab or closing its app-server also leaves its used Codex threads available to reopen. Worktabs does not import every thread in Codex history; a thread gets a row when it is used or resumed in that tab. Temporary (ephemeral) threads are not saved as restorable history. The conversation contents remain in Codex's own storage.

Codex's internal title and description generation does not appear as a conversation or affect badges, counters, unread results, notifications, or stop warnings. User-created temporary conversations still appear while they are open.

Claude questions and plan approvals show as waiting from the start of the request. If multiple decisions are pending, answering one leaves the conversation waiting for the others.

Claude background agents share the parent conversation’s row. If the parent finishes first, the row stays busy and Worktabs still warns before interrupting the work. An outstanding approval takes priority. The parent’s result appears when its last background agent finishes.

Claude background commands (Bash commands run in the background and Monitor watches) can keep running after the turn ends. The row then keeps the turn's result, done or read, and shows a chip with a terminal icon and the number of commands before the elapsed time. In Sessions the chip follows the title, and the details add "Background commands: 1". These rows do not count as working and cannot be archived until the commands end. Closing, suspending or restarting the tab warns that the commands will stop, idle tabs are not suspended automatically, and updates that restart the tab wait for the commands, as they do for unsaved files. When a command ends and Claude starts a turn to report it, the row goes back to working. The chip goes away when the last command ends, when a Monitor watch reaches its time limit, when Claude stops it, or when the conversation's claude exits.

In **Sessions**, hover over a Codex card for the names of its subagents or search for a name to find the parent. Open **Dashboard** and look under **Activity** to see each subagent's state.

Archiving a Codex conversation also archives its subagents, even one still shown as working; a subagent that starts working again comes back to the list. Children keep working and waiting badges, but their completion does not create a separate green unread result or completion notification; the parent reports the combined result. Worktabs also uses the parent's reported child statuses to recover a missing child completion event. A completed spawn or wait tool alone does not mean the child has finished. Names, roles, and parent IDs survive an app restart once observed. Older saved rows gain these labels when the extension next reports their metadata. Internal guardian, review, and compaction threads stay hidden.

Clicking a restored row waits for the tab's helper extension to register, then switches the chat sidebar to the saved thread. If the extension or route is unavailable, Worktabs explains the failure and tries to show the Codex sidebar. A rejected thread resume also shows a warning. Threads deleted, archived, or moved to a different Codex home may no longer be restorable.

Worktabs also waits up to five seconds for the requested thread to appear in the visible Codex composer. URI dispatch alone is not treated as a successful reveal and does not clear an unread result. A blank or unsupported composer gets the same warning and history fallback. Switching tabs, restarting, or selecting another thread cancels the old confirmation.

- In Projects, each conversation fits on one line. The elapsed time appears next to its state icon when there is room. Hover for the activity, timing and recent progress. Screen readers get the same details.
  - For working and waiting, elapsed time shows how long the state has lasted ("12 min", "1 h", "2 d"). For done and error, it shows how long ago the turn ended ("5 min ago").
  - The count starts again from 0 each time the state changes. When you approve and Claude goes back to work, the working time counts from the approval.
  - After a restart, an idle conversation without a recorded result shows how long ago you sent the last prompt, if known. The tooltip identifies this time. Opening a conversation leaves it unchanged.
- In the tab in front, the row of the conversation that a chat in view shows (in the chat panel or an editor tab) is highlighted, as the row of the tab in front is. Its worktree row then keeps only the line at its left, so that one row stands out. When the chat panel and an editor tab show different conversations, both rows are highlighted.
  - It follows a switch made inside the chat (from its history, or "New session") a moment after you click or press Enter or Escape in the tab, and when a conversation starts or a prompt is sent.
  - While the chat is hidden or still loading, shows VS Code's own chat, or shows a conversation that cannot be identified, no conversation row is highlighted, and the worktree row is highlighted as before. A new conversation gets its highlight once its row appears.
- Click a conversation row to switch to its tab and bring that conversation to the front. For a conversation in an editor tab, that editor tab comes to the front. For one in the chat panel, that panel switches to the conversation.
  - The work area shows the current startup step and elapsed time. Press **F6** to reach the startup controls. Choose **Show details** for completed steps and planned extensions. A filled bar measures only the current transfer or extraction. Once the editor opens, a strip above it follows the request until the conversation opens.
  - While waiting for the helper, **Cancel**, switching tabs, closing the tab or restarting its server cancels the selection. Shared extension preparation can continue. Only the latest selection goes to the helper. Once sent, the request can no longer be cancelled.
  - After 90 seconds without startup progress, you can keep waiting or retry. **Reload and retry** reloads the workbench once if the server is running but the helper has not registered. After ten minutes, automatic opening pauses until you retry. If startup fails, fix the problem shown in the tab and select the conversation again.
  - For troubleshooting, `logs/reveal.log` records a random ID per attempt, startup and opening events, and elapsed milliseconds. The events distinguish preparation, waiting for a shared sync, checking versions, copying each package, installing it, starting the server, connecting, helper registration and the response to the open command. For Codex, the final opened event requires the exact thread in view. The log omits paths, credentials, extension names and conversation details.
- When you start a new conversation in the chat panel, or pick another one from the history, the previous conversation keeps running in the background (its claude process stays). So the row of the previous conversation stays too. Click the row to switch the chat panel back to it. A row stays after its claude ends too, until you archive it.
- Hover over the row of an idle, done, or error conversation to see an archive button. Press it to remove the row from the list.
  - The conversation's claude is not stopped. If it is still working in the background, it goes on. This is the same as archiving in the Claude Code extension's conversation list.
  - Working and waiting-for-approval conversations cannot be archived. An archived conversation comes back to the list when it starts working or waits for approval again (such as when you open it from the chat panel's history and send a prompt). There is no undo button, so use this to bring one back.
  - Archiving a done conversation you have not seen marks it as seen.
  - The archive is a mark only inside Worktabs. It survives a restart. It does not call Codex's `thread/archive` or move its stored thread log. When the running Codex extension reports that a thread was actually archived or deleted, Worktabs removes its saved row too. Closing a loaded thread alone does not remove its saved row.
- A worktree row's badge is the most urgent state of its tab and of the conversations listed under it. Archived conversations do not count.
- When a conversation's working folder moves to a worktree it is not listed under, the row shows an arrow and the destination as space allows. Hover for the full path. Clicking the row opens the chat in its original tab.

#### The worktree a conversation works in

An agent started on the main worktree often makes another worktree and works there. Worktabs lists such a conversation under that worktree.

- It applies to conversations of a tab open on the repository's main worktree. A conversation opened in another worktree stays there.
- Working in a folder means editing a file there, running a command after `cd` into it, or `git -C` with it. Reading a file elsewhere does not count. For Codex it is the folder a command ran in.
- When the conversation starts work in a new worktree of this repository, its row moves there. Revisiting an older worktree leaves the row in place. If you remove the new worktree or start work in another repository for the first time, the row returns to the main worktree.
- If a worktree disappears outside Worktabs, refresh **Projects**. The conversation returns to the main worktree in **Projects** and **Sessions**. Any editor still open on the removed worktree stays accessible under **Other folders** so you can save your work.
- The row still belongs to the main worktree's tab. A home icon marks it. Archiving it and its menu go to that tab, and that tab's counts and stop warnings include it.
- Clicking it shows its chat beside the code of the worktree that lists it. The chat stays in the main worktree's tab, and the code is the worktree's own tab, which opens if it was not open. A click on its card in Sessions, on a notification or on a badge does the same. In **Chat**, only the chat shows, and the worktree's tab opens when you press **Review** or **Code**.
  - **Review** shows the changes of that worktree, and its number counts them. The side bar highlights the worktree's row.
  - A worktree that you have not trusted yet opens in Restricted Mode. Choose **Manage** in its banner to trust it. VS Code shows its own question only in a tab that has the keyboard focus, which stays in the chat.
  - When the agent makes another worktree while you watch, the view stays as it is. Press **Code** or **Review** to go to the new one.
  - Click a worktree or tab row, or switch tabs with the keyboard, to see that tab whole, with its own chat.
  - Tabs over SSH always show their own code. Worktabs does not keep the arrangement across restarts.
- The worktree that lists it shows its state. The main worktree does not.

#### The PRs of a conversation

A conversation shows the PRs that its agent has linked to it, in any repository. One agent often opens and merges several, and some of them in other repositories.

- In Projects, one PR shows as its number and opens on a click. Several show as a count: `5/8` means that 5 of 8 are merged. Click it for a menu of all of them.
- In Sessions, a card shows up to three PRs and how many more there are. A narrow sidebar shows one.
- PRs that are open come first, then drafts, those whose state is unknown, merged ones and closed ones. The first one gives the count its color. Hover to see the PRs of each repository with their states.
- A PR of another repository has that repository's name, such as `tools#12`. When two repositories have the same name, the owner shows too.
- The row leaves out a single PR that the worktree row above it already shows.
- Colors and check marks are those of the [worktree rows](#prs-and-ci), without the CI of merged PRs. A gray PR has no known state. `gh` may be missing or not signed in to that host, or the account may not have access to the repository. The PR still opens. The PRs of a tab in WSL or over SSH stay gray after a restart until the tab runs.
- Worktabs reads the states when a PR is linked, when an agent finishes its work, after Claude runs a command such as `gh pr merge`, and when the window comes to the front if 15 seconds have passed. It reads them every minute while CI runs, and never reads a merged PR again. **Refresh the repository list** also reads them.
- For Claude Code, the links come from the session's transcript. Claude Code links the PRs that it creates, and others it works on, such as those it comments on. For Codex, they are the PRs that `gh pr create` makes while the conversation runs in Worktabs. A PR made another way does not show.
- The newest 100 links of each conversation survive a restart.

### Filter

Type in the field at the top to filter by owner name, repository name, worktree name, branch name, issue number (`#20`) and title, conversation title, and the number (`#20`, `tools#12`) and title of a conversation's PRs. Esc clears it.

- Clicking a row that goes to a tab also clears it: a closed worktree (opens its tab), an open tab, or a conversation. The repository then shows in "Open repositories", expanded, with its other worktrees: the section, the owner, and the repository unfold if they were collapsed. Expanding or collapsing a row, and the buttons on a row, keep the filter.

- In "Open repositories" and "Other repositories", the filter also matches owner names (and the host of an owner not on github.com). When an owner name matches, all repositories of that owner show (the owner stays expanded or collapsed as it was). An owner with a matching repository expands.

- In "Repositories not cloned", the filter matches repository names and descriptions, and owner names. An owner with a matching repository expands. When an owner name matches, all repositories of that owner show (the owner stays expanded or collapsed as it was).

### Top bar

- To the right of "Worktabs", badges show the number of conversations waiting for input (magenta exclamation mark) and working (blue ring). A badge with 0 is hidden.
  - The badges count conversations, not tabs. Two conversations waiting for approval in one tab count as 2. The count in the window title works the same way.
  - Press a badge to move to a conversation in that state. Each press moves to the next one, and after the last it goes back to the first (in the order tabs were opened, and within a tab, the order conversations started).
- Drag a blank part of the title bar to move the window. Choose [**Home**](#visualizer) for activity, usage and the Harness report. Choose **Chat** to show only the agent chat in every tab, **Review** for the chat beside the changes ([Review](#review)), and **Code** for the whole VS Code ([Immersive chat](#immersive-chat)). [**GitHub**](#github-pages) opens the active repository in Worktabs. **Security** shows the app's outbound connections as they happen and reports them over a period ([Security view](outbound.md#security-view)). While Home is open, its button shows only when a connection waits for your approval.
- Click the gear on the right to open **Worktabs settings**. The title shows the installed version and whether it is a stable release or a preview. In release builds, click **Check for Worktabs updates** to see the result in settings.
- In **Worktabs settings**, **Agents**, **Appearance**, **VS Code** and **Locations** share the **Save** button. **Extensions and updates** has its own actions and saves each change at once. **Open settings file** opens the file in your default editor.
  - **Agents** also sets the permission mode new Claude Code conversations start in (shown while Claude Code is enabled; open tabs use it for their next new conversation) and **Suspend unused tabs after (minutes)** (`0` never suspends; a new value applies at once). See [config.md](config.md) for `permissionMode` and `idleSuspendMinutes`.
  - **Appearance** starts with **Display language**: follow the system, English or Japanese, for Worktabs and VS Code. It applies after Worktabs restarts.
- **Worktabs settings > Open source** lists code-server and the two optional visualizers with their repositories, versions and licenses. The code-server version is the one configured for downloads. A custom installation may differ.
- The buttons beside the sidebar filter work on repositories.
  - Circular arrow (reload the repository list): reloads the repositories from ghq (including inside WSL) and from the settings, the worktrees of expanded repositories, and the remotes (for every repository, for the row icons and visibility icons; it also asks again about SSH aliases and the gh sign-in). The icon spins until loading is done. Then it also asks GitHub again for repositories not cloned (the icon does not spin for this).
  - "＋": "Add repository…" (adds the git repository of the picked folder to the settings), "Clone repository…" (clones any repository by its URL; see "[Clone by URL](#clone-by-url)" below), and "Open folder…" (also opens folders not under git).

### Immersive chat

**Chat**, left of **Code**, lets the chat of a tab fill the area beside the sidebar. The VS Code title and menu bars, activity bar, sidebars, editor, panel and status bar are out of sight. The row of agent tabs stays visible. Switching agents sends nothing. **Code** brings the workbench back with its sizes, without reloading the chat or losing what you have typed.

In **Code**, the selected chat stays next to Sessions. Explorer or Source Control sits between the chat and the editor. Drag either divider to adjust the widths. All tabs share one chat width and one side bar width ([Review](#review) keeps its own): a width you drag in one tab applies to the others and is kept across restarts. A narrow window may narrow them for a while, and a closed side bar stays closed ([architecture.md](architecture.md#width-of-the-right-chat-panel)). The terminal opens below the editor in the default layout.

For a conversation that [works in another worktree](#the-worktree-a-conversation-works-in), the chat stands alone on the left and that worktree's tab, without its own chat, on the right. The divider between them sets the same shared chat width. The chat takes at least 300 pixels and the code 400, except in a window too narrow for both. When the chat's tab has to show its editor, for example for a diff that Claude asks you to approve, it takes the whole area. Click the conversation again, or press **Code** or **Review**, to go back.

Worktabs moves the chat only when VS Code shows the agent in its secondary sidebar beside the editor. Other views and unsupported layouts keep VS Code's usual arrangement. Switching back to **Chat** hides the editor and restores the chat to the full area beside Sessions.

- Chat, Review or Code is one choice for all tabs. Worktabs starts in Code and remembers your choice across restarts. Switching tabs, or opening a conversation or a new chat, keeps the view.
- Chat, Review and Code remember separate window widths across restarts. They start at the same width, and Review follows Code's until you resize the window in Review. Resize the window in any view to change just that width. The views share the height and position. Worktabs moves the window left if the wider view would run off the display. Chat takes its width once the open tabs show Chat. A tab that does not answer, for example while its SSH connection is down, holds this up for a few seconds at most. Switching views leaves maximized, minimized, full-screen and snapped windows alone.
- A tab that you open, resume or restart in Chat stays covered by its startup screen until the chat is ready, so the editor does not show first. The cover comes off early if the folder is not trusted yet, and after 15 seconds at the latest. Press **Code** meanwhile to start in Code.
- **Chat** can be pressed once VS Code has started and you trust the folder. A folder you have not trusted shows the whole workbench, and follows the choice once you trust it.
- Click a link to an HTML page (`.html`, `.htm` or `.xhtml`) in a Claude Code or Codex response to open the page in the system's default app for HTML files, usually your browser. The view stays as it is. A link that names a line opens in the editor, and so does a page in an SSH tab, one in a tab whose [outbound mode](outbound.md) is Strict or Offline, or one that cannot be opened. To open a page in the editor instead, Ctrl+click its link (Cmd+click on macOS).
- When any other file link in a Claude Code or Codex response, or a file name in a Claude Code tool row such as **Read** or **Edit**, opens in the active tab's editor or image preview, Worktabs switches all tabs to **Code** and restores its window width. Press **Chat** to return to the previous Chat width. External links and links that fail to open a file leave the choice and width alone. For a conversation that works in another worktree, the file opens in that worktree's tab, at the same line, and the chat stays beside it. A link with a relative path opens the worktree's own copy if there is one. A file that cannot open there opens in the chat's own tab.
- Showing the editor another way brings the whole workbench back in that tab only. It stays there until you press **Chat** again, or the tab starts again. The other tabs, your choice and the window width do not change.
- If the chat of a tab cannot be shown alone, its whole workbench stays. A message says so only for the tab in front when you press **Chat**.
- If the secondary sidebar is closed or shows something else, **Chat** shows the tab's agent first.
- In **Home**, choose **Back** or press Esc to return to Chat, Review, Code or GitHub.

### Review

**Review**, between **Chat** and **Code**, shows what an agent changed: the chat, Source Control and the diffs of all changed files, without the panel. Staged and unstaged changes each get their own diff tab, and you can ask about them or commit them right there.

- Review covers uncommitted changes. After a commit it has nothing to show.
- For a conversation that [works in another worktree](#the-worktree-a-conversation-works-in), Review shows the changes of that worktree beside the chat.
- The tab in front opens its diffs when you press **Review**, and another tab when you switch to it. Coming back to a tab leaves it as you left it, unless it has new changes to review. Press **Review** again to open the diffs again.
- When a conversation in a tab finishes or fails, a number beside **Review** shows how many files have changes you have not reviewed. It clears when you open Review in that tab, or when you commit and come back to the tab. No number appears while the diff tab in front holds all the changes. Numbers are not kept across restarts.
- **Chat** and **Code** close the diff tabs Review opened, except ones with unsaved edits. Tabs you had open before stay open, and Review pins a preview tab so that a diff does not replace it. They also put the side bar and the panel back as they were.
- Review keeps its own chat and side bar widths. Until you drag a divider in Review, it uses Code's.

### Width

Drag the right edge of the sidebar to change its width. Hover there for a moment and a line appears at the edge.

- While you drag, the tab on the right follows the width.
- The width is 180 to 600 pixels. When the window is narrow, the sidebar stops where 320 pixels are left for the tab on the right. When you widen the window, the sidebar goes back to the width you set by dragging.
- The width you set is kept in `window.json` in the data folder and restored on the next start.
- Double-click the right edge to go back to the default width of 260 pixels.

### Colors

Use [Worktabs settings > Appearance](config.md#appearance) to use the Worktabs themes everywhere, with one dark and one light theme. Choose **Follow VS Code** to get your previous settings back. In that mode, run **Preferences: Color Theme** in a tab and search for **Worktabs** to try the six dark and six light themes. The helper installs them without changing your selected theme, fonts or syntax overrides. In Restricted Mode you can still choose a theme. The helper commands and local server stay off until you trust the workspace.

The sidebar's colors follow the VS Code theme of the tab in front (background, text, borders, selected row, input field, count badges). They change when you switch tabs and when you change the theme in VS Code. The screen shown while a tab gets ready uses the same colors.

- Worktabs uses light and dark sets of colors for state marks, the WSL tag and usage bars. The selected worktree keeps the theme's leading edge when a conversation needs approval.
- The last theme matched is kept in `theme.json` in the data folder, and the next start shows those colors first. If no theme has ever been read, the colors follow the OS light or dark mode.

## Project accounts (beta)

On Windows, open **Settings > Agents** and turn on **Use multiple accounts (beta)**. The switch applies immediately. Leave it off to keep the usual sign-ins. Try this on disposable projects first. The account names are labels you choose. Check the actual sign-in in each extension before sending work.

1. In **Settings > Accounts**, add a name for Claude Code or Codex. You can reuse it across projects. Each agent has its own list.
2. Close the project's tabs and any open **Add worktree** dialog. Right-click the main repository in **Projects**, choose **Project accounts**, then pick an agent and a name. Other agents keep their current sign-in.
3. Open the project and sign in through the extension. Windows and each WSL distribution need separate sign-ins. All linked worktrees use the choices for the main repository. SSH, macOS and Linux do not support project accounts.
4. Check the header and the account shown when creating a worktree. If a branch suggestion needs a sign-in, open an existing tab to sign in or type a branch name yourself.

Each combination of accounts has its own editor layout and synchronized settings. If Worktabs cannot match a saved conversation to the current selection, it stops the tab. Close it, select the original accounts and reopen it. Use **Default** for conversations from before the beta. Switching accounts does not move conversations between accounts.

The sidebar shows limits for the active tab. For an additional account or a WSL tab, it uses reports from that agent. If there is no matching report, usage can be unavailable. The Dashboard and Harness still summarize activity on this computer. Adding a name does not add its log directory to Dashboard scans.

To turn the feature off, close the affected tabs and choose **Default** for each assigned agent in each project first. Removing a name leaves its client files on disk. Projects that still reference it need an explicit choice.

## Confirmation and warning dialogs

Dialogs such as the confirmation for closing or exiting and for deleting a worktree use the same theme colors as the sidebar and have the same shape as VS Code's dialogs. They dim the whole window and appear in the center.

- Enter presses the focused button (the default button when the focus is not on a button). Esc cancels. Tab cycles only inside the dialog, and the left and right arrow keys move between buttons.
- When a dialog closes, the focus goes back to the tab or the sidebar that had it before.
- You can select and copy the detail text. Pressing Ctrl+C with nothing selected copies the heading and the detail together.
- When two dialogs are due, they appear one after the other. If you close the window while a dialog is shown, the dialog is canceled and the exit confirmation follows.

## Badges and notifications

| Display | State |
|---|---|
| Thin hollow circle | Unopened |
| Triangle filling from left to right | Tab starting |
| Gray pause bars | Idle |
| Rotating blue ring | Working |
| Pulsing magenta exclamation mark | Needs an answer to a permission check or a question |
| Green check | Done (you have not seen that conversation's result yet) |
| Red cross | Error, or code-server stopped |
| Hollow circle | Suspended |

The triangle repeats while the server starts. It does not measure how much time is left. With reduced motion enabled, all these marks stay still.

Opening a tab or returning to the window clears unread only for the conversation shown in a visible chat panel or editor. Other conversations stay unread, including another agent's result in the same tab. Switching the panel's agent or conversation clears that conversation's unread mark within a few seconds. If the panel is hidden, still loading, or its conversation cannot be identified, unread marks stay. Clicking a conversation row clears only that row when its conversation can be opened.

When a conversation in a background tab starts waiting for approval, finishes, or fails, an OS notification appears. Notifications also appear when the Worktabs window is inactive. A result behind another chat in the active, focused tab becomes unread without sending a notification.

- Notifications are per conversation, so one arrives even when another conversation in the same tab is working.
- Click a notification to move to its tab and bring that conversation to the front. Clicking it in the notification center after the toast has gone does the same.
- Clicking a notification from before the app was restarted moves to the tab, but does not bring the conversation to the front. If the app has exited, it starts the app.
- When a conversation waits for approval and the window is inactive, the taskbar also flashes.

## Tabs

### Codex approvals

Worktabs prefers **Approve for me** in a new Codex conversation when the extension allows it. To use manual approval, choose **Worktabs settings > Agents > Codex approval for new conversations > Ask for approval**. The preference is shared by Worktabs tabs and survives restarts. Claude's permission setting is separate.

The Codex permission control shows the effective mode. When automatic review is unavailable, the extension normally stays on **Ask for approval**. Resuming a saved conversation keeps its mode. Changing the mode yourself in an open composer takes precedence there; changing the Worktabs setting applies to the next new conversation. Automatic review keeps the sandbox and can deny requests.

### Claude panel

Open the Claude panel with "New session" from the Claude icon (Session Manager) in the activity bar. The conversation history lives in `~/.claude`, so conversations from other VS Code windows and the CLI also appear in the list.

In a tab opened for the first time (such as a new worktree), the app shows the Claude Code chat panel in VS Code's secondary sidebar. The focus stays in the editor. VS Code first shows its built-in chat there, but it is empty because the AI features are turned off. Tabs where you closed the secondary sidebar or switched it to another view are left as they are ([architecture.md](architecture.md#helper-extension)).

All tabs share one chat panel width, and [Review](#review) can keep another. Until you set one, the editor and the chat panel are about 2:1. Drag a divider to change it ([Immersive chat](#immersive-chat)).

### VS Code settings

Tabs of worktrees of the same repository share VS Code settings.

- This covers settings (theme, font, and so on), keyboard shortcuts, snippets, and user tasks and MCP settings.
- When you change a setting in one tab, it applies at once to the other running tabs of the same repository. Suspended tabs get it the next time they start. Tabs of new worktrees also start with the same settings.
- Keyboard shortcuts, snippets, tasks, and MCP settings reach other tabs the next time each tab starts (restart or resume from suspension).
- Tabs of different repositories do not share settings. Tabs of folders that are not git have their own settings each.
- Enabled and disabled extensions, panel layout, and command history stay per tab ([limitations.md](limitations.md#vs-code-settings)).

How it works is in [architecture.md](architecture.md#sharing-vs-code-settings).

### Keys

- Ctrl+Alt+PageUp / PageDown moves to the previous or next tab (in the order tabs were opened)
- All other keys (Ctrl+W, Ctrl+Tab, Ctrl+P, and so on) go to VS Code

### Right-click menu

Right-click an open worktree for:

- Restart
- Suspend
- Reload
- Open in File Explorer ("Open in Finder" on macOS, "Open in File Manager" on Linux)
- This branch's PR (when the remote is GitHub and the branch is not the default branch)
- Copy path
- Developer tools
- Close
- Remove worktree… (not for primary)

Right-click a repository row for: Add worktree… (git repositories only), GitHub (Repository, Issues, Pull requests, Actions; when the remote is GitHub), Open in File Explorer, Copy path, and Close all tabs (when tabs are open). The "Other folders" row shows only Close all tabs.

In a trusted workspace, right-click a file in VS Code's Explorer. On Windows, including WSL tabs, select **Worktabs: Open with Windows Default App**. On macOS, select **Worktabs: Open with macOS Default App**. On Linux, select **Worktabs: Open with Default App**, which uses `xdg-open`. SSH tabs do not offer these commands. For example, a `.pptx` file opens in PowerPoint if PowerPoint is your default app for presentations.

"Open in File Explorer" and "Worktabs: Reveal in File Explorer" in the right-click menu of VS Code's explorer open a new tab in the frontmost File Explorer window if one is open (windows on another virtual desktop are not used). If none is open, they open a new window. **Open in File Explorer** in the right-click menu of a file link in a Codex response does the same. SSH tabs cannot show a remote file there.

On macOS, these are "Open in Finder" and "Worktabs: Reveal in Finder", and they open in Finder. They are not grouped into tabs ([limitations.md](limitations.md#macos)). On Linux they are "Open in File Manager" and "Worktabs: Reveal in File Manager".

### Suspend and restore

- Suspending a tab stops its code-server and claude to free memory. Click the tab and it comes back in about 3 seconds, with the open Claude conversation tabs restored along with their content.
- A WSL tab keeps its address while it is suspended, so you can resume it right away. If another program is using that address, the tab opens on a new port and VS Code may show **Restricted Mode**. Check the folder before trusting it again.
- With the `idleSuspendMinutes` setting, unused tabs are suspended automatically ([config.md](config.md)).
- The tabs open last time are restored on the next start. Only the active tab starts; other tabs start when you select them.
- When you reopen a closed tab, it also returns to the screen it had before closing (open files, Claude conversations in editor tabs, the sidebar view, panel sizes). This holds after the app restarts too. Once the worktree is deleted, it can no longer be restored ([architecture.md](architecture.md#code-server)).
- The window's size, position, and maximized state at close (and when moved or resized) are restored on the next start (`window.json` in the data folder). The sidebar width is too ([above](#width)).
  - When the saved position would barely show on any screen, such as after a monitor was unplugged, only the size is restored and the window appears in the center.
  - The size is shrunk to fit the screen it appears on.

## Harness

Choose **Home**, then **Harness** to see recorded Claude Code and Codex activity. The repository picker shows which repository the report covers. Counts include all its worktrees.

Open **Skill evidence** to see calls by name and confirmed reads by file for the selected agents. Select a Claude Code skill to compare calls and reads over 7 and 30 days. A quiet week might just mean you had no matching tasks. Check its description against what you asked Claude to do. **Open SKILL.md in Code** takes you to the file.

The inventory shows the files of the current worktree and the user's settings. When the tab has the worktree root open, you can open its instruction files, skills, commands, agents and settings from the details. User files and files outside the worktree stay read-only here.

Choose a different repository in the report to inspect it without opening a tab. The list includes repositories with records, those in the sidebar and those with open tabs. Without an active Git tab, Harness starts with a listed repository. To edit a file in another repository, choose **Back**, open its worktree, then return to **Home** and **Harness**.

- Choose a repository, agent and the last 7 or 30 days. A recorded day has any observation. An active day has a turn or tool call. A session start alone counts only as a record. The combined report counts each local date once, even if both agents worked that day. A missing date gives no evidence of inactivity. A dash means no measurement. A zero means no matching events in the available record.
- Compare each agent's own turns and tool calls. Claude Code counts tool starts and Codex counts completed tool items. Tool calls include MCP calls. A provider with turns and no calls shows 0.0 calls per turn. Without turns, the ratio is unavailable. Combined totals count all recorded events across the selected dates.
- Open **Recording details** to see when both turn and tool counters were available for each agent, which dates were excluded and how many sessions started on days without recorded turns or calls. The summary flags partial coverage and exclusions even when the details are closed. A late start can leave a partial first day. Older observations remain visible even if the start is unknown. Dates excluded for legacy estimates affect Claude Code only.
- The summary shows session starts, turns, tool calls and approval requests by agent. Questions are separate. Open **More measurements** for the breakdowns, timing and commit comparison.
- Codex counts live turns, completed tool items, successful subagent spawns, MCP calls and explicit skill events. Claude skill events count Skill tool calls. Claude inventory cards also include typed skill commands. The size of AGENTS.md describes the current file. Automatic Codex loads and implicit skill use are unknown. Reported Codex token increments can be incomplete.
- Expand **Codex tokens** to see cached input, other input and output. Cached input divided by all measured input gives the cache hit rate. It is unavailable with no input. Output already includes reasoning. Totals include earlier records even when a breakdown is missing. The report shows how many tokens have a breakdown.
- Worktabs counts the last reported increment on the first update of a live turn, then increases in the cumulative total. Resume snapshots and duplicate totals add nothing. A counter that moves backwards can leave gaps. Tokens per turn use only Codex turns. The ratio appears when the recorded increments match the amounts reported for completed turns on every selected date. Missing samples, unfinished turns, turns crossing midnight and older totals can leave it unavailable.
- Claude Code reports a successful Read through its existing post-tool hook. Codex must classify a single action as a read, return output and exit successfully. A listing, a failed read or a path in a prompt gives no evidence. Reads of `SKILL.md` under `.claude/skills`, `.agents/skills` and `.codex/skills` are grouped by relative file across worktrees. A leading `~/` identifies a user file. Read counts are lower bounds from live events only. A dash means there is no confirmed read. A read does not count as an invocation.
- Codex calls include the definition path when reported under a recognized skill directory. Other calls identify a name. When several Claude definitions share it, the report leaves their individual counts blank. A finding about a missing call requires Claude activity on a date after the current file appeared or changed and both activity counters started. File timestamps can change on checkout. Missing evidence and same-day changes cannot support this finding.
- Expand the cost row to see Claude startup size, repeated subagent loads and measured hook durations. The estimates use current files. Recorded time includes older cumulative durations. For each hook and day, the larger of the cumulative duration and the measured duration counts once. The mean divides only the duration with known samples by the number of timed runs. For example, 48 runs and 10,803 ms in old records give a total with an unknown sample count. An old zero alone cannot confirm a measurement. A timed run of 0 ms can. Coverage is partial when some recorded runs or durations lack a matching sample count. Hook times may overlap and silent hooks can go unreported.
- Expand approvals for counts by tool and date. Questions are separate. A denial need not have a matching request. Codex denial outcomes are unavailable.
- Compare a recent harness commit with up to seven full days on each side, independent of the period picker. The comparison skips the change day and today. It uses the current worktree's history and activity across all worktrees. The report warns when any selected agent has fewer than two active dates on either side with both counters running from midnight. This checks for repeated observations. Workloads can change independently of the commit, even with more days.
- The inventory and findings cover Claude Code.
- The **Instruction map** starts at CLAUDE.md or the first available file. Select a neighboring file or an instruction card to see all its direct sources and dependencies. A solid path marks a current import or an observed load. A dashed path marks a link alone. The same relationships appear as an indented list on narrow screens or with more than eight neighbors.
- The files describe the current worktree. Each path count uses only Claude Code loads that named that parent during the selected period. A file can still have loads from an earlier import or an unknown parent. The total includes those loads once. Links, mentions, tool reads and the presence of AGENTS.md provide no evidence of an automatic load. Selecting a path never grants file access.
- Four lanes of cards: instruction files (CLAUDE.md, the files it imports, rules, auto memory), commands and subagents, skills and MCP servers, and hooks.
  - A solid card is in the files and was used. A faded card is in the files and has no matching recorded use in the period. A dashed card was used but is not in this repository's files (built-in subagents and commands, auto memory, MCP servers set up outside the repository's `.mcp.json`, the app's own hook).
  - An instruction file shows how often it loaded, how often agents read it again with the Read tool, and how often subagents loaded it.
  - Hooks are grouped by event and command. Potential matches count starts, turns or tool calls covered by the matcher. A script can filter these further. Stop summaries confirm runs even without output. Other events report only the results seen in the transcript, such as output or a block. Silence alone says nothing about execution or success. Only recorded blocks and errors create hook findings.
- Choose **Details** on a finding or select an inventory card to compare the current files with observations. Details appear alongside the inventory or below the selected row in a narrow window. **Close details** returns focus to that row. Press Esc to return to Code. Selecting a skill compares 7 and 30 days. Refresh keeps the selected item while it exists. Only eligible files in the open worktree offer an action to open them in Code. A file may be loaded and still read again, a hook may leave no trace, or an instruction file may be linked without being imported.
- The report uses live observations. It skips days containing older transcript estimates, including mixed days. Repeat reads require a load followed by a Read in the same session while Worktabs is running.
- The files are read each time the view opens or "Read again" is pressed. The counts come from the live Harness record, which Worktabs keeps on this computer independently of Dashboard's log setting ([config.md](config.md#data-folder)).

## Visualizer

Choose **Home** above the sidebar. Home hides the sidebar and fills the window below the title bar. Choose **Back** in the same spot or press Esc to return to your previous view. The sidebar keeps its width.

In a local or WSL Git worktree, Home opens on **Dashboard** and remembers the last tool you selected. **Team** and **Rungraph** start when you select them if already installed. On SSH or without an active Git worktree, you can still open **Harness** for a listed repository. Worktabs hides **Home** when no repository is available.

Team and Rungraph are third-party tools. Worktabs downloads one only after you choose **Download and start** on its card; until then, nothing of it is downloaded or run, and Dashboard and Harness work without them.

### Dashboard

**Dashboard** shows **Activity** and **Usage** side by side. Choose **All** to see everything. To filter both columns, choose **Repository** or **Worktree**, then pick an open repository or worktree. The filter leaves your editor on its current worktree. Dashboard remembers each selection while that repository or worktree is open. If you close it, the filter follows the active tab. Each column scrolls on its own. In a narrow window the columns stack, with Activity first.

**Activity** uses the same date groups as **Sessions** across the open tabs, including folders outside Git. Completed and inactive conversations stay in the list. **All** lists every open tab. Each row shows the agent, host, worktree and time in the current state. Indented Codex subagents carry the name shown in Sessions (nickname, title, role, or agent path), share their parent’s open action and count once as a family.

Claude Code subagents also get their own indented rows, like Codex subagents. A row is named after the task the parent gave the subagent (the Agent tool's description), with the subagent's type, such as `Explore` or `general-purpose`, in a small tag beside it. Until the description is known, the type is the name. Each row has its own state, time and bar: working or waiting while Worktabs hears from it, **Done** with a check at the end of its bar when its end is confirmed, **Failed** when Claude reported a failure, and **Interrupted** when it was stopped. A subagent that nobody has heard from for ten minutes, or that was still running when its parent was interrupted, shows **Not confirmed to end** with a dashed ring in the warning color. Its bar stops where it was last heard from, and a dashed outline with a "?" covers the time since. Dismissing those subagents in the sidebar hides their rows here too, until they are heard from again. Each of these rows also has **Dismiss** beside **Open parent**, which hides only that row. It is the way to clear them after the parent was interrupted, when the sidebar offers no ×. Like the sidebar's ×, it stops nothing, leaves the counts, stop warnings and Time view as they were, and the row shows again if the subagent is heard from. Rows with a confirmed end and Codex subagents have no **Dismiss**. These rows live only in memory: they go when the parent's Claude process ends or Worktabs restarts, and their names are never saved.

The timeline aligns the same period across conversations. Choose **30 minutes**, **2 hours**, **8 hours** or **24 hours** at the top right of the column. It starts at 2 hours and keeps your choice until Worktabs quits. The times under the axis fall on round times, every 5 minutes, 30 minutes, 2 hours or 4 hours. Labels that would not fit are left out. Very short intervals stay at least 2 pixels wide, and hovering over them shows their real times. Solid bars show observed work. Striped bars show waits. A check marks a confirmed completion. Blank space means Worktabs recorded no interval there. Switching views keeps the history. A disconnect leaves a gap. Closing the tab clears its history. After a restart, the conversations of the restored tabs get back their intervals of the last 24 hours, with a gap for the time Worktabs was not running.

Subagents that ended before the chosen period, with nothing to draw in it, are folded away. This applies to Claude Code and Codex alike. A line under the parent, **Subagents with no activity in this period**, shows how many there are. Choose it to show or hide them. A longer period brings them back in place, and a row folds as its last interval leaves the period. While the pointer is over the list, rows stay where they are. Subagents that are working, waiting or not confirmed to end always show, as does a subagent with one of its own on show. Conversations themselves are never folded.

Hover over a bar for its times and duration. Keyboard users can focus the timeline for a screen reader description. Inspecting a bar leaves the conversation closed. Narrow windows keep the text and actions in view and hide the chart.

Choose **Open conversation** to switch to its tab and open the chat as you would from the sidebar. Worktabs resumes a suspended tab. A disabled button explains why the conversation is unavailable. The list uses the sidebar’s activity data and starts no viewer.

#### Stalled conversations and worktrees

A card at the top of **Activity** lists the conversations and worktrees that nobody touched for 7 days. Its heading shows how many there are and the period. The card is hidden when nothing is stalled. Choose its heading to fold it. Worktabs remembers that until it quits.

- The last touch is the latest of the last prompt, the last commit and the last file change. A worktree counts the prompts of the conversations in its tab. A conversation counts the commits and file changes of its worktree. The file change is the newest modification time among the files Git reports as changed, so Worktabs does not scan the whole worktree.
- Each row shows the age and what touched it last.
- The chips show what the worktree still holds: changes not committed, commits on no remote branch, and the branch's pull request in the sidebar's colors. Choose the pull request chip to open it. **Nothing left behind** means none of them. A repository without a remote shows no chip for commits.
- A worktree row offers **Open worktree** and **Remove this worktree…**. A conversation row offers **Open conversation** and **Archive**. Removing uses the sidebar's removal checks and confirmation. Archiving takes the conversation off the list, as the sidebar's archive button does.
- The main worktree of each repository, the worktree of the active tab, and conversations that are working, waiting or running background commands are never listed. The same exclusions apply when you filter the Dashboard.
- Worktabs reads the worktrees the sidebar lists and the conversations of the open tabs, when Dashboard opens and every 5 minutes while it is open. It reads Git again for a worktree only after a few minutes. The pull requests are the ones the sidebar's rows already read, so Worktabs makes no GitHub calls for the card. A repository whose rows the sidebar has not shown yet has no pull request chip.
- Worktrees in WSL are read only while Worktabs is connected to the distribution. Worktabs never starts a distribution for the card. Worktrees and conversations on SSH hosts are not listed.

To change the period, choose **Change period** on the card. It opens **Worktabs settings > Agents > Dashboard: stalled after (days)**. You can also set `stalledDays` in the settings file ([config.md](config.md)).

#### Usage, Time and PRs

The right column has three views, **Usage**, **Time** and **PRs**. Choose one in the column's heading. The page remembers the choice until Worktabs quits, as it does Activity's period. **Daily** shows the last 30 days and **Monthly** the last 12 months, in every view. The scope buttons apply to all three.

**Usage** and **PRs** start off, including after an upgrade. Open either view and choose **Open agent settings**, or go to **Worktabs settings > Agents**. Check **Read agent logs for Dashboard usage** and choose **Save** to include past and future sessions, even in unrelated projects. **Cancel** leaves your choice unchanged. Worktabs remembers it on this computer. While this setting is on, opening Dashboard can send repository and branch names and PR numbers to GitHub to match usage to PRs. The old `harnessRecord` setting never turns this on.

Uncheck the box and save to stop reading logs for these views. Worktabs hides the results and stops looking up PRs for these totals. **Time** still works. Existing totals and PR matches stay in the [data folder](config.md#data-folder) without further pruning. To remove them, quit Worktabs and delete `token-usage.json` and `pull-requests.json`. Turning the setting back on includes sessions from the time it was off if their logs are still available.

**Usage** counts the tokens Claude Code and Codex used. **All** covers every repository and folder.

- The tiles show today, this month with its daily average, the period with its split between Claude Code and Codex, and the cache hit rate. The cache hit rate is cache reads divided by all input: cache reads, cache writes and uncached input.
- The chart stacks each day or month by token type: cache read, cache write, output and input, from the bottom. The bars keep their real proportions, so cache reads usually dominate. Choose **Model** or **Repository** to stack by those instead. Hover over a column or focus the chart and use the arrow keys for its details.
  - **Model** groups the models under each provider’s mark. Claude models use terracotta, Codex models use violet and Antigravity models use teal. Each provider shows its two largest models, up to four in all. The rest are grouped as **Other**.
  - **Repository** colors the four largest repositories green, blue, lime and violet, from the largest. The rest are grouped as **Other**. A color only gives the rank in the period, so a repository can change color when the period or scope changes.
- The lists rank models and repositories by tokens in the period, with their share and cache hit rate. Models show their provider's mark.

[Antigravity token history](#antigravity-usage) requires a separate opt-in on the same page and covers this computer only.

With the setting on, Worktabs reads only the usage fields, the working folder and its Git branch, and the paths in tool calls from the agents' own logs: Claude Code transcripts under `projects` in `CLAUDE_CONFIG_DIR` (default `~/.claude`), subagent transcripts included, and Codex session logs under `sessions` and `archived_sessions` in `CODEX_HOME` (default `~/.codex`). It counts every conversation in those logs, including CLI sessions outside Worktabs. Each API call counts once, even when a resumed or forked conversation, a subagent or an archived Codex session repeats it in another file. Prompts, replies and tool contents are never stored. Of the paths, only the worktree they point into is kept.

Each call belongs to the worktree its conversation works in, and to that worktree's repository:

- A conversation works in the worktree its latest tool call pointed into: a file it read or edited, a folder it searched, an absolute path in a shell command (such as `cd <path>` or `git -C <path>`), or the `workdir` of a Codex command. That worktree applies to the reply with the tool call and to the replies after it, until a tool call points into another worktree. So a conversation or subagent started in the main worktree that works on another worktree by its path counts toward that worktree.
- Only paths inside a worktree Worktabs knows count: the worktrees of the listed repositories (Git's list, read again at most every 5 minutes for repositories with token usage), and worktrees calls went to before, including those removed since. Other paths, such as files outside any repository, change nothing. A worktree removed before Worktabs read the calls that worked in it is not known, and those calls stay with the conversation's working folder. This is the case for much of the work done before Worktabs followed tool calls.
- Before its first such tool call, a conversation counts toward its working folder. Each subagent transcript follows its own tool calls.

A worktree counts toward its repository, including worktrees removed later. A folder outside any repository Worktabs knows appears as **Unknown folder**. Worktabs guesses the repository of a removed worktree that it never saw from its name, such as `<repository>-<task>` next to the repository.

While enabled, Worktabs reads the logs of this computer and of the WSL distributions it is connected to, about every 30 minutes and each minute while Dashboard is open. A distribution's new usage is read the next time Worktabs connects to it. Usage on SSH hosts, on other computers and in logs that were deleted before Worktabs read them is not counted. Claude Code deletes transcripts after 30 days by default. The counts stay on this computer in `token-usage.json` in the data folder for the current month and the previous 12 months ([config.md](config.md#data-folder)).

**Time** shows how long conversations worked and how long they waited for you, from what Activity observed. It shows whether the bottleneck is on your side.

- The tiles show the work time in the period with its daily average, the time spent waiting for you with its share of the work time, the median time to reply to an approval or a question with how many there were a day, and the median time from a finished turn to the next prompt.
- The chart stacks each day or month: work, waiting for an approval or an answer, and waiting for the next prompt. Hover over a column or focus the chart and use the arrow keys for its details.
- The list ranks repositories by their waiting time, with its share of their work time.

What counts:

- **Work** is the time a conversation was working. **Waiting for approval or answer** is the time it waited for you to approve a tool or answer a question (the waiting state).
- **Waiting for the next prompt** starts when a turn ends (done, failed or stopped) and ends with your next prompt. Each wait counts at most 60 minutes, so a conversation left open overnight does not swamp the totals. Its median uses the same capped durations.
- Only observed time counts. Time while Worktabs was closed, while the tab was stopped or suspended, or before an agent reported a restored conversation is never counted as waiting. A wait cut short this way counts up to that point, but only waits that ended with your reply or prompt give the medians.
- A parent and its subagents count once, in the state Activity shows for them: the family waits while any member waits, and works while any member works.
- Time belongs to the repository and worktree of the conversation's working folder (or its tab's folder), placed as token usage is.

The times stay on this computer in `activity-time.json` in the data folder for 13 months ([config.md](config.md#data-folder)). They hold no titles, prompts or replies.

**PRs** relates tokens to the pull requests they went into, as a measure of effort per change rather than raw volume.

- The tiles show how many PRs merged in the period, the median tokens per PR with the largest, the period's tokens that belong to no merged PR with their share, and the average fix rounds per PR (see Rework below).
- **PRs with the most tokens** lists the PRs merged in the period, largest first, with the repository, the day each merged and its rework. Choose a PR's number or title to open it on GitHub. The first 10 are shown; choose **Show all** for the rest.
- **Per PR by repository** shows each repository's median tokens per PR, how many merged, and their average fix rounds (— when none are known). A repository with tokens but no merged PR in the period is listed last without a median.
- In **Monthly**, a chart shows the median tokens per PR for each month.
- A PR counts every token attributed to it, also those used before the period. The Dashboard filter limits the count to tokens in the selected scope. A PR without agent tokens is not listed.

How tokens are attributed:

- Each API call keeps the Git branch of the worktree its conversation works in (see Usage above). In the conversation's own working folder, that is the branch the agent recorded: the branch Claude Code records on each line of its transcript, or the branch a Codex session started on. Older Codex sessions do not record a branch. In another worktree, it is the branch that worktree had checked out when Worktabs read the call. It is kept with the worktree, so a removed worktree still matches its PR. A worktree that switches branches later does not move the tokens already counted.
- Worktabs asks GitHub with `gh` for the merged PRs whose head branch has that name, in the repository of the worktree. This works after the worktree is removed, because the repository of each folder is kept. Squash and rebase merges match too, since only the branch name is compared. PRs from forks are left out.
- A day's tokens on a branch go to the first PR from that branch that merged on that day or later. A branch name used for several PRs gives each PR the days up to its merge. Tokens after the last merge belong to no PR yet, and move to the next PR from that branch once it merges. Matching is by local day, so work on the day of a merge counts toward that PR.
- Tokens outside Git, on a detached HEAD, without a recorded branch, on a branch without a merged PR, or in a repository not on GitHub count as **Not in a merged PR**. They are never dropped.

Rework ([#424](https://github.com/worktabs/worktabs/issues/424)) shows where work went through many rounds. Each PR row has up to three chips after its merge day:

- **Fix rounds** count the prompts you sent in a conversation after the agent's turn had finished. They go to the PR the same way as that conversation's tokens. Worktabs reads only the fields that say a line is a prompt you typed and that the previous turn ended, never what the prompt says, and keeps only the count. The first prompt of a conversation is not a fix round, and neither is a prompt sent while the agent is still working. Lines the agent or Claude Code writes in your name do not count: tool results, task notifications, messages from other sessions, a compaction's summary, and a subagent's lines, its delegation prompt included. For Claude Code, a prompt counts when the transcript marks it as typed by a person, which Claude Code versions without that mark do not do. For Codex, a `user_message` after a completed or interrupted turn counts.
- **CI failures** count the workflow runs on the PR's commits that failed before it merged: a GitHub check suite created before the merge that ended in failure, a timeout or a startup failure, or that has a check run that failed in any attempt (a workflow that failed and then passed when run again counts once). Cancelled and skipped runs do not count. Commit statuses from other services are not read. Worktabs reads the last 50 commits of a PR and 10 check suites per commit. When a PR has more and no failure was found, its CI failures are not known.
- **Pushes after opening** count the pushes and force pushes to the PR's branch after the PR was created and up to its merge, from the branch's activity on GitHub. A push of several commits counts once. GitHub's newest 100 activities of the branch are read; when they do not reach back to the PR's creation, or GitHub has no activity of the branch up to the merge, the count is not known.
- A chip turns amber at 3 or more fix rounds or 5 or more pushes, and red with ✗ at 1 or more CI failures. Otherwise it is quiet. A count that is not known has no chip rather than a 0.
- Fix rounds are counted from the update that added them. Worktabs does not read the logs again for them, so a PR whose tokens started before that day has no fix round chip. The **Fix rounds** tile averages the PRs whose fix rounds are known and says how many those are. On a new computer, the logs are read from the start, and fix rounds count for every log that is still there.

Worktabs keeps GitHub's answers in `pull-requests.json` in the data folder ([config.md](config.md#data-folder)) and asks again after 30 minutes, only for branches with tokens since their last merged PR. A PR's CI failures and pushes are asked once its tokens point to it, and kept for good once asked an hour after its merge, as a merged PR's history no longer changes. Asked sooner, or without an answer, they are asked again after 30 minutes. Opening Dashboard does not call GitHub each time. Choose **Refresh** next to the status line to ask again now. `gh` runs where the repository is: in WSL for a repository in WSL, signed in there. When `gh` is missing or not signed in, or GitHub is out of reach, the status line says so and the tokens count as not in a merged PR. A failed attempt is retried after 30 minutes or on **Refresh**.

The toolbar credits the project's GitHub owner. Choose **☆ Star on GitHub ↗** to open the repository in your browser. You decide whether to star it on GitHub. A **Sponsor** link appears only for projects with a verified funding link.

If the selected version is missing, a card in the center shows the version, permissions and a link to the exact source commit. Choose **Download and start** to continue. You can inspect the source or switch tabs without approving the download.

These third-party tools use code-server’s Node. Worktabs limits file reads to the tool folder, Claude Code projects and Codex session logs. Team also reads the Codex session index. Worktabs honors `CLAUDE_CONFIG_DIR` and `CODEX_HOME`. It restricts writes, new processes and outgoing connections. A tool that cannot start with these limits stays closed. These controls do not fully isolate the tools. Worktabs downloads the reviewed version from npm (Rungraph) or GitHub (Team). It checks the archive’s SHA-256 before extraction. A matching checksum confirms the expected file. It cannot guarantee that the code is safe.

- **Team** uses [What’s My Agent Doing](https://github.com/Charonyuu/whatsmyagentdoing) to show the last 24 hours of Claude Code and Codex activity across all projects, including CLI sessions outside Worktabs. Switch between 2D and 3D or pick another scene in place of Office. Hover over **Team** to see the environments. The same list appears above the viewer. Each agent’s details include its environment.
- [Rungraph](https://github.com/fayzan123/rungraph) shows Claude Code and Codex runs for the current worktree. Pick a run on the left to explore its branches. Starting an agent in an external terminal is disabled.

Team includes this computer and the WSL distributions already connected to Worktabs when you open it. It never starts a stopped distribution or reads from SSH hosts. If a connection drops, Team marks that distribution unavailable and removes its agents until Worktabs reconnects. To include a newly connected distribution, stop and reopen Team.

Team shows titles, prompts, replies and tool details from the listed environments as soon as it opens. Select an agent to read available conversation history. If the environment list changes just as you open Team, check the updated list and open Team again.

Both viewers keep running behind **Code** and **Harness**. Switching between local and direct WSL worktrees keeps Team and its scene open and stops Rungraph. Switching to an SSH tab stops both. Choose **Stop viewing** to return to Dashboard or select another viewer to switch. The agents keep running.

On Windows, Rungraph matches both drive letter cases and both path separators when filtering by worktree. In WSL, it uses the Linux path in the distribution.

The viewers read existing local logs. These can include prompts, file contents and tool output. A conversation can remain in the sidebar after its transcript is gone. Rungraph and Team each serve their page on a local port while running. Worktabs authenticates requests from the viewer with a new key each time it starts.

Worktabs adds no hooks for these viewers and writes nothing to the worktree or the agents’ settings. It stores the web tools under `visualizers` in its data folder. In WSL it installs the Team reader and Rungraph under `~/.worktabs` as needed. Only Rungraph needs WSL localhost forwarding.

When a viewer is ready, Worktabs removes unused versions of that tool from its local cache and, for a WSL tab, in that distribution. Running viewers keep their files. Cleanup is retried on a later launch.

## GitHub pages

Choose **GitHub** at the end of the view buttons in the title bar to browse the active worktree’s repository in Worktabs. The button appears when Worktabs finds a github.com remote. Sign in separately in this view. Worktabs remembers the sign-in across restarts.

Use the toolbar to go back or forward, reload, return to the repository, copy the address or open the page in your default browser. Choose **Code** to return to the editor. Worktabs keeps your page while you switch views within the same repository. Changing repositories clears the page and its history.

Use a GitHub passkey or password to sign in here. If you usually sign in with Google or Apple, choose **Open GitHub settings in browser** when prompted. Add a passkey or password to the same account, then return to Worktabs and sign in. Signing in to GitHub in your default browser does not sign you in to Worktabs.

The built-in browser stays on github.com and blocks downloads. For other sites or downloads, open the page in your default browser. On sign-in pages, **Open in browser** opens the repository.

The sidebar and its menus still open GitHub pages in the default browser, including GitHub Enterprise ([supported hosts](architecture.md#github-buttons)).

- Hover over the icon at the left of a repository row (the GitHub logo) for a moment, and buttons for the repository, Issues, Pull requests, and Actions appear right below it. This works in both "Open repositories" and "Other repositories", and also when the row is collapsed.
  - The buttons appear on top of the row below, so other rows do not move. No row is set aside for buttons in each repository, so the list stays compact.
  - Just passing over the icon does not show them (keep the pointer there for 0.3 seconds). This keeps you from pressing a button when you meant to press the row below.
  - They disappear when the pointer leaves both the icon and the buttons. Esc, a click elsewhere, or scrolling also hides them.
  - Clicking the icon expands or collapses the row, like the rest of the row.
  - "GitHub" in the right-click menu opens the same pages. Use it with a pen or touch.
  - For a repository with a red dot on its icon (PRs of your own approved but not merged; see [above](#repositories)), "Approved" and the numbers of those PRs appear under the buttons. Press one to open that PR. The dot only sits on top of the icon, so hovering works the same. In a narrow sidebar, the numbers wrap.
  - They do not appear for repositories known not to be on GitHub (such as GitLab, and repositories with no remote). Even when collapsed, this is known from the remote the main process read (the same as the row icon [above](#repositories)). Only on the first start, before the remotes are read, they appear.
  - When git cannot read the remote at that moment (it takes over 5 seconds, or a WSL distribution does not answer), the buttons still appear, as the row icon says. The remote is read again later, and the PRs and CI of the worktree rows wait until then (see [architecture.md](architecture.md#github-buttons)). The failure is written to `logs\repos.log` in the data folder.
- PR for this branch: open it from the PR number in the worktree row (below) or from the worktree's right-click menu. For a branch without a PR, the branch icon that appears on hover ("Create a PR") opens the page for creating a PR. It does not appear for the default branch or for worktrees with no branch checked out.

### PRs and CI

A worktree row shows the PR icon and number of its branch. The color is the PR state.

| State | Color |
| --- | --- |
| Draft | Gray |
| Open | Green |
| Merged | Purple |
| Closed | Red |

- A PR of your own that is approved but not merged (the same as the dot on the repository icon [above](#repositories)) shows text such as "PR #12 Open, Approved, CI: Successful" on hover.
- To the right of the number is the CI result: ✓ (green) for success, × (red) for failure, ● (yellow) for running.
  - For an open PR (including drafts), it is the CI of the PR's last commit.
  - For a merged PR, it is the CI of the merge commit (the run triggered by the push to main).
  - Closed PRs and PRs without CI show nothing.
- Hover to see the PR title and the name and result of each check (such as `CI / Test (windows-latest): Failed` or `Release / Release (Windows): In progress`). Failed checks come first. More than 10 are grouped as "and 3 more checks". Press to open the PR in the default browser.
- When the same branch has several PRs, the open one is shown, else the newest.
- A worktree made from a PR ([worktrees.md, "Create from a PR"](worktrees.md#creating-from-a-pr)) shows the PR it was made from. This works for PRs from forks too. Until the state is read, or when it cannot be read because gh is missing, only the number shows, such as `#71`.
  - When the remote repository does not have that PR (such as when origin was later changed to another repository), the row shows the PR found by branch name, as for other branches. If there is none, nothing shows. PRs on other rows are not affected.
- Rows without a PR (the default branch, branches with no PR yet, a detached HEAD) show only the CI result of the worktree's HEAD commit. On the main row after `npm version` and push, this is both the CI of the push to main and the Release of the tag push.
  - Hover to see the commit hash and the name and result of each check. Press to open the checks page of that commit.
  - Only runs triggered by pushes to that row's branch are shown. Runs triggered by tag pushes (releases) show only on the default branch row. A branch just made from main has the same HEAD commit as main, but does not show main's CI.
  - When HEAD has not been pushed (is not on GitHub), nothing shows. When HEAD moves forward, CI running on the previous commit no longer shows.
- The CI of the merge commit and of the HEAD commit shows only for a while after the last run (after a check started or finished): 1 hour for success, 1 day for failure and running. This keeps ✓ marks from piling up on old merged PR rows, and keeps results from days ago on a main row you have not pulled. The CI of an open PR always shows.
- Nothing shows for repositories not on GitHub, or without gh or when gh is not signed in.
- The state is reloaded when you expand the repository, when a worktree's branch or HEAD changes, when Claude finishes its work, and when the Worktabs window comes to the front (if 15 seconds have passed since the last read). While a shown CI run is running, it is also reloaded every minute.
  - When Claude pushes, creates a PR, merges, or creates a release (`git push`, `gh pr create`, `gh pr merge`, `gh release create`, and so on), the state is also reloaded 10 and 30 seconds later. Right after a push, GitHub may not have registered the CI yet, so a read may show nothing.

## Claude usage

The bottom of the sidebar labels each provider separately. Each percentage shows the share **used**. Each window shows the period, bar, percentage and reset time marked with ↻. Claude and Codex use the same labels for 5-hour and weekly windows. In a narrow sidebar, reset times and monthly amounts move below the bar. In a short window, scroll the footer to see more limits.

- An exclamation mark and stripes warn you from 80% usage. At the limit the bar turns red and the percentage becomes bold. The warning uses the value before rounding, so 79.9% displays as 80% without a warning.
- A thin vertical line across the bar shows how much of the window has passed: where the usage would be now if it went up evenly and reached 100% at the reset. In a 5-hour window, 2.5 hours in, the line is in the middle. A bar that stops before the line leaves room to use more; a bar past it reaches the limit before the reset at this pace. The line moves every minute.
- Hover over a row or press Tab to focus it and see the reset date and time, where the line is (such as "Even pace: 50% by now"), and when the value was received.
- Worktabs reads usage at startup and every 5 minutes, even without an active conversation. Responses in a Worktabs tab also update it immediately. The background read uses the installed extension's CLI and the account signed in on this computer; it sends no message to a model.
- Values are not yet received from Claude in WSL tabs (the WSL wrapper replaces itself with claude, so it cannot see the output). Usage is per account, so if you use Claude in a Windows tab, that value shows.
- Accounts with a monthly spend limit, such as Claude Enterprise accounts, also get a **Month** row: how much of the limit has been spent, with the amounts (such as "$0.09 / $100") where a window's reset time goes. Hover over it or focus it for the exact amounts. The limit's reset time is not reported, so none is shown, and its bar has no line for the even pace. Pro and Max accounts with extra usage turned on may get the row too.
  - The Month row comes only from the background read, so it can be up to 5 minutes old. Responses in a tab do not change it.
  - Its bar shows stripes from 80% and turns red when usage or the account reports a reached limit.
- The last value is kept in `usage.json` in the data folder. Values older than 15 minutes become unknown; expired limits are removed. The Claude section stays visible while enabled, with "Waiting for refresh" or "Usage unavailable" when no current value is available.
- Some accounts, such as Claude Enterprise accounts, have no 5-hour or weekly limit. When a read works but reports neither those windows nor a monthly spend limit, the section says "No 5-hour or weekly limit". "Usage unavailable" is only for reads that failed.
- Background reads use Claude's experimental usage control API. Incompatible versions, API-key accounts, missing authentication or network failures show unavailable usage and retry on the next refresh. If the API changes the fields of the monthly spend limit, the Month row goes away rather than showing a wrong value.

## Codex usage

When Codex is enabled, the sidebar footer also shows **Codex · Used**. Worktabs reads quota at startup and every 5 minutes through a short-lived connection to the installed CLI's app-server, using the account signed in on this computer. No conversation or model turn is started. The extension's notifications and read responses also update usage on Windows, macOS, and WSL; account changes trigger another background read. Sign in with ChatGPT to receive values.

- Only reported windows are shown; absent optional windows do not create empty "Secondary" rows. Window labels use the reported duration, such as "15 min", "5 hours", or "Week". Missing durations use "Primary" or "Secondary". Bucket names appear only when multiple buckets need to be distinguished.
- Percentages show usage. The same warning appears as for Claude at 80% and the same red bar and bold percentage at the limit. Hover over a window or focus it with Tab for the full reset date and received time.
- A window with a reported duration gets the same line for the even pace as Claude's windows ([Claude usage](#claude-usage)). A window without one, or with an unknown value, gets no line.
- Quotas are account-wide. Tabs report snapshots of the same quota; their percentages are never added together. Older requests cannot replace newer observations. A notification updates its bucket; a full read replaces the bucket list.
- Before data arrives, the footer says "Waiting for usage". Unknown values show a dash rather than 0%, with their status on the same row. After a reset, they say "Waiting for refresh" until another report arrives. After 15 minutes without an update, the percentage becomes unknown and says "Stale usage".
- Background refreshes and routine account notifications keep the last values visible until a successful read replaces them. Failed reads keep those values too, subject to the usual reset and 15-minute stale rules. While account identity is being rechecked, new quota reports cannot replace the displayed values until the same account is confirmed.
- The provider says "Refreshing usage" only while a background read is running. A failed read shows "Usage unavailable", a timeout shows "Usage refresh timed out", and data rejected by the account or snapshot fences shows "Usage refresh rejected", even when an old window remains. These states do not change the old value's received time. Hover over the provider or a window, or focus its heading or row with Tab, for the last received time, last refresh attempt, and next scheduled refresh. A stale row with no read running is waiting for that next attempt.
- Each background read has a 20-second deadline, including finding the CLI. Account notifications during a read restart identity and quota requests within that deadline. Overlapping refresh requests share one pending retry; the normal 5-minute schedule continues after failures.
- If usage stays stale, inspect `logs/usage-refresh.log` in the data folder. Each JSON line records the provider, attempt and completion times, duration, outcome, failure or rejection category, accepted account/quota event counts, rejected event count, last quota receipt, and next scheduled attempt. This distinguishes a failed acquisition from data that was obtained but could not be applied. The log contains no emails, account identity hashes, tokens, account responses, quota payloads, or raw CLI diagnostics.
- Signing out or confirming a different account clears the Codex values. During a login or logout request, the footer says "Waiting for account". API-key-only accounts say "Usage unavailable with API key". Failed reads without previous values, or successful empty quota reads, show "Usage unavailable".
- The most recently observed account supplies the footer. An account change clears snapshots from other tabs, which must report their account again before contributing. If account identity has not been reported, values are shown conservatively from the latest eligible observation. This is not a comparison of multiple signed-in accounts.
- Codex values are held in memory only. Restarting Worktabs waits for new data. Tokens, account emails, full authentication responses, credits, and reset-credit details are not sent to the sidebar or saved.

## Antigravity conversations

While the panel is loaded, Worktabs shows running conversations, questions, approval requests, and results. If Google reports a nested conversation with a parent ID, it appears under its parent. A conversation without a title shows the last part of its ID. Select the row to reopen the conversation.

## Antigravity usage

For token totals, open **Settings > Agents**, enable **Read agent logs for Dashboard usage**, then check **Include local Antigravity token counts from all projects, including past conversations**. The second box is off by default. Dashboard counts input, output, cache reads and cache writes for saved local conversations. It uses the workspace when Google reports one folder. Google does not report a Git branch for these records. They do not contribute to per-PR counts. Turning off the second box stops new scans and retains previous totals.

When you enable [Antigravity](extensions.md#google-antigravity), Worktabs runs `agy usage --json` at startup and every five minutes. The command reads the local account's quota without sending a prompt. If you just signed in, allow up to five minutes for the first reading.

The sidebar shows the percentage used and the reset time for each reported limit. For example, if Google reports 93% remaining for the week, Worktabs shows 7% used. Separate headings identify model groups when Google reports more than one. A failed read clears the values. A reading older than 15 minutes loses its percentage until the next refresh.

## Updating Worktabs

At start and twice a day after it, Worktabs asks GitHub for its newest release. When a newer version is available, the sidebar shows the installed and available versions. Open **Worktabs settings** to move the update controls below the version number. Choose **Check for Worktabs updates** to check immediately. Read the release notes, start the download or choose **Later**. Builds you made yourself do not ask.

- "Release notes" opens the release on GitHub. "Skip this version" stops offering that version (the menu still finds it).
- "Update" downloads the zip of the release, checks it against `SHA256SUMS.txt`, and extracts it next to the app. The app keeps running meanwhile. The bar in the card fills as the download goes.
- Then the card says the new version is ready. Choose **Install on quit** in Settings to confirm the default. Closing Settings also leaves the download ready for the next quit. "Restart now" waits until no tab is working or waiting for approval and there are no unsaved edits, then quits and starts the new version. While it checks the tabs, the button reads "Checking tabs…". Choosing it again in the sidebar or in Settings does not start a second check. The tabs come back as after any restart.
- After Worktabs quits, a small script waits for it and for everything started from its folder to exit, moves the app aside, moves the new one in, and deletes the old one. If it cannot, the previous version stays, and the card says why at the next start.
- On Windows, the next start also writes the swap's details to `logs\updates.log` in the data folder. They give the app's process ID, how long each wait took, and the step that failed: waiting for processes (`wait`), removing an earlier `.old` folder (`remove-old`), moving the app aside (`move-app`), moving the new version in (`move-new`), or moving the app back (`move-back`). If processes kept running from the app's folder, each one gets a line with its executable name, process ID, parent process ID, start time and Electron process type (such as `renderer`). Anything that could not be read says `unknown`. From each command line it keeps only the process type, never the arguments, the executable's path or environment variables. The card keeps its short message.

It replaces the folder or `Worktabs.app` the app runs from, so the installer and the SmartScreen warning are not needed. On Windows, the entry in "Apps & features" shows the new version, and the uninstaller stays. The app cannot update itself when it cannot write to the folder that holds it (for example, if you installed it under Program Files), or on macOS when it runs from where macOS moved it (start it from Applications after removing the mark, [install.md](install.md#macos-zip)). The card then links to the release page to update by hand.

`updateCheck: false` turns off the checks at start ([config.md](config.md)).

### Preview releases

In a release build, open **Worktabs settings** and turn on **Receive preview releases**. The choice is saved immediately. Choose **Check for Worktabs updates** or wait for the next scheduled check. Worktabs offers the newest compatible stable or preview version. This setting does not affect code-server or extensions.

The heading always shows the version you are running. Turning previews off cancels a pending preview installation and leaves the installed version in place. If a download is in progress, wait for it to finish before changing the setting. A newer stable release will be offered as usual. For example, `0.27.0` is newer than `0.27.0-preview.2`.

To **go back now**, turn off previews while running a preview and click **Return to stable…**. Check the version shown. It is the latest stable release for your machine and can be older than your preview. Back up your data folder first. An older version may be unable to read settings or data written by the preview. Choose **Install stable** for the displayed version, then restart or quit as for a normal update. **Cancel** leaves the preview installed and keeps future checks on stable. Turning previews back on before quitting also cancels a pending return.

## Updating code-server and extensions

Use **Extensions and updates** in Worktabs settings or in the update card to see sources and versions, import desktop extensions or VSIX files, and check for updates. Claude and Codex come from Open VSX by default; Codex can also be imported. Desktop imports need periodic updates in VS Code and re-importing; VSIX imports need newer files. These are local-source checks, not global Marketplace notifications ([extensions.md](extensions.md)). Updates wait for Claude and Codex turns to finish and edits to be saved. If Worktabs cannot see whether Codex is working in a tab, the sidebar asks you to close that tab first. Idle instances stop before shared extensions change.

The app does not update code-server or the extensions (Claude Code and the language pack) on its own. An available update appears in **Extensions and updates** while Settings is open. Choose **Apply updates** there. Closing Settings returns both update cards to the sidebar. Reopening Settings shows the same progress and any tabs blocking the update. This does not start another check or download.

- If an update cannot start, the card shows the reason. You can dismiss it and keep using the sidebar.
- Press "Update", and the app first downloads code-server. Then it waits until no tab is working or waiting for approval and there are no unsaved edits, and updates. A tab that does not answer the check holds the update up as well, until it answers or you close it. While it waits, "Cancel the update" cancels it. While it downloads and extracts code-server, the bar in the card fills as each goes. While it installs, the bar moves to show that it is still working, as the installer reports no percentage.
- Before restarting tabs, the app starts one instance of the new version in the background and checks it: no login screen, the folder opens, the display is in the display language, and Claude Code starts. When code-server itself changes and Codex is installed, it also opens the Codex chat and checks that it starts within 60 seconds without VS Code stopping responding. If these checks fail, it goes back to the previous version.
- Finally, running tabs restart with the new version. Suspended tabs start with the new version the next time you open them.
- Only the one previous version of code-server is kept. To go back by hand, set `codeServerVersion` in the settings file to the previous version and restart.
- Updates are offered only once a release has been public for a few days: 2 days for Claude Code and Codex, 7 days for code-server and other extensions. Worktabs offers the newest release that is old enough. The code-server download is checked against the SHA-256 that GitHub publishes. Change the delays in **Settings → Extensions and updates** or with `minimumReleaseAge`. After a check, a release that is still waiting can be installed once without waiting ([extensions.md](extensions.md#minimum-release-age)).

Why versions are pinned, and how the update works, is in [architecture.md](architecture.md#updates).
