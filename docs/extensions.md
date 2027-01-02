# Extensions and updates

**English** | [日本語](ja/extensions.md)

Click the gear in the title bar and choose **Extensions and updates**. When an update is offered or fails, **Extensions and updates** in the sidebar's update card opens it too. The table shows each extension's source and version. Worktabs uses the extension's own chat panel and bundled executable, not a terminal replacement or a separately updated CLI.

## Settings on the page

The page has no **Save** button: these are saved to the [settings file](config.md#settings-file) as you change them.

- **Check for updates at start** (`updateCheck`) looks for new versions of Worktabs, code-server and the extensions when Worktabs starts. Turning it off also stops the checks while Worktabs runs (Worktabs twice a day, imported extensions every minute) without a restart; **Check for updates** here and **Check for Worktabs updates** still check when you choose them.
- **Extra extensions to install (Open VSX)** lists the `extensions` setting. Type an ID such as `publisher.name` and choose **Add**: Worktabs saves it and installs it at once, as a start installs a missing extension, from Open VSX and after the [minimum release age](#minimum-release-age). The table then shows it, or why it is missing. WSL tabs install it at their next start. **Remove from list** takes an entry out of the setting; the extension stays installed. Worktabs manages the selected agents and language pack separately.

Settings and extension management follow the Worktabs UI language, including action labels, source status, file-picker titles, and import validation errors. Extension and product names, version numbers, paths, and target platform identifiers keep their original text.

## Codex Settings

In a local tab, open **Codex Settings** from **Chat** to see the settings over your conversation. Close the settings window to return to the same chat. In **Code**, settings open in an editor tab. If you disable modal editors with `workbench.editor.useModal` set to `off`, Worktabs switches to **Code** and restores its window width when the Codex Settings tab appears.

## Google Antigravity

1. In **Settings > Agents**, select **Antigravity**. To open it in new desktop tabs, select it as the default agent.
2. Check **Antigravity global permission preset** and choose **Save**. Check the **Google Antigravity** row in **Extensions and updates** to follow the Open VSX installation.
3. Open a local tab. If another agent opens, select **Antigravity** in the secondary side bar alongside the other agents. In a narrow side bar, open **…** to see the other tabs.
4. Sign in through Google's panel. The extension installs and starts its own `agy` server.

When you enable Antigravity in **Settings > Agents**, Worktabs selects **Auto** if Google has no saved preset. Auto can approve commands and edits without a prompt. Choose **Request Review** for manual review. If you already use Antigravity, Worktabs keeps your current choice until you change it.

Saving a preset changes [Google's global default](https://antigravity.google/docs/permissions/) outside Worktabs too. Project settings, conversation choices and organization policies still apply. Use Antigravity's own **Settings > Permissions** for individual tool and network rules.

With Antigravity installed, the default tab order is **Claude Code**, **Codex**, **Antigravity**. Existing local tabs adopt this order once. You can then drag the tabs into a different order.

In **Chat**, open the sidebar inside Antigravity and select **Settings**. By default, settings open over the chat. Close the window to return to the same conversation. In **Code**, or if you set `workbench.editor.useModal` to `off`, settings open in an editor tab.

Finish setup before you add a worktree with a task. If Worktabs cannot confirm the draft, choose **Copy task** and paste it into a new chat.

If you previously added `Google.google-antigravity` as an extra extension, Worktabs keeps it enabled and preserves your default agent.

Use Worktabs-managed code-server. In desktop tabs, Antigravity runs where you open the folder, including WSL and SSH. Sign in on each host. The permission preset in Worktabs Settings applies to the local computer. SSH tabs that run the browser on the host use another enabled agent if available.

Worktabs reads [usage limits](usage.md#antigravity-usage) and tracks conversations while the panel is loaded. Projects on the same host share Google's sign-in. Worktabs cannot assign a different Google account to each project. You can enable [local token history](usage.md#antigravity-usage) and [connect Antigravity to Local MCP](local-mcp.md#connect-antigravity). Changes to Google's panel messages or the way code-server loads webviews can interrupt tracking or leave the panel blank.

## Sources and update responsibilities

| Extension | Default source | How to update |
|---|---|---|
| Claude Code, Codex, and Google Antigravity | Publisher's Open VSX release for the selected target | Check and apply updates in Worktabs, or re-import from the selected VS Code folder or VSIX file |
| Extra configured extensions | Open VSX, unless imported | Apply Worktabs updates, or re-import from the recorded source |
| Language pack and Worktabs helper | Worktabs-managed | Keep with code-server and the app's helper version |

Claude does not require desktop VS Code. Anthropic [documents Open VSX installation for VS Code forks](https://code.claude.com/docs/en/vs-code#install-the-extension). Worktabs saves compatible Open VSX releases of enabled agents as local packages (snapshots). Codex Audio is excluded because it requires a desktop UI extension host that code-server does not provide. Existing Audio snapshots are not installed, updated, or restored with Codex. An already installed copy can be uninstalled from the Extensions view; Worktabs will not reinstall it. See [Taking releases from Open VSX](#taking-releases-from-open-vsx).

- Worktabs downloads missing agents at startup and when you enable them in **Settings**. A tab waits for its own agent. Tabs starting together share the same download. If it fails, select the tab to try again.
- At startup, Worktabs checks the local extension list and the installed manifests. If the requested version is installed, Worktabs leaves its saved package unopened. It checks the package against its saved SHA-256 before using it for installation, repair or rollback. A damaged backup can therefore go unnoticed until it is needed.
- Disabling an agent stops automatic installs and updates for that agent and its pack. Enabling it again keeps its saved source. VS Code and VSIX imports keep their sources until you explicitly switch. Existing Codex installs without a known gallery source keep running as before.
- On the first update of a local gallery install, Worktabs saves the working files before replacing them. If the copy fails, the current version stays installed. If the update fails, Worktabs restores the saved copy without downloading the old version. After a successful update, expand the row to restore the last different version.
- WSL uses separate Linux snapshots for each architecture. See [WSL](#wsl).

For Antigravity, branch name suggestions use the extension's installation of `agy` under `~/.gemini/bin`. For Claude Code and Codex, suggestions use the executable inside the active extension. A separate CLI install on `PATH` is not required for Claude or Codex. Each suggestion reads the active extension index again, so applying an update, re-importing, or restoring an extension changes the executable used on the next attempt. Worktabs keeps executable installation and updates with the extension's source above.

If the extension or executable is missing, the add-worktree dialog points to setup in Worktabs. Enable the agent to install it from Open VSX, choose a version on its row in **Worktabs settings > Extensions and updates**, or import it for the computer's platform and architecture. If authentication is missing or expired, open the provider's chat panel in a Worktabs tab and sign in. For WSL, use a tab in the same distribution as the repository; its Linux extension and login are separate from Windows. Worktabs does not manage Codex login or edit its configuration.

For desktop imports, periodically open VS Code and update there. **Open VS Code** launches the desktop app; Worktabs does not operate its updater. Return to Worktabs, check for updates, and apply the newer local version. This checks active versions in the recorded folder, not the latest release worldwide. For VSIX imports, periodically obtain and import a newer compatible file. Desktop VS Code offers **Download VSIX** and **Download Specific Version VSIX** ([official instructions](https://code.visualstudio.com/docs/configure/extensions/extension-marketplace#can-i-download-an-extension-directly-from-the-marketplace)).

## Comparing versions

On Windows, Worktabs shows WSL controls when it knows the architecture of a WSL tab or has a saved Linux package. Opening Settings does not start a distribution. With no known WSL target, the table shows the sources for Windows. **Import into** still lets you choose either Linux architecture to prepare a package.

Worktabs prefers an architecture it has seen in a WSL tab over one known only from a saved package. If both architectures are relevant, use the architecture picker to switch between them. **Compare** shows the version in use on Windows beside the package prepared for the selected WSL architecture. **Prepared** means the package will be used when a matching WSL tab next starts. A running distribution may still use an older version. Expand a row to compare sources, restore a version or install a waiting release for one target. **Open all details** expands every row.

Choose **Windows** or **WSL** to compare the two sources for one target. On macOS the table always shows sources for this computer. A filled circle marks the selected source. Select an extension's name to open its public page in your browser.

Worktabs applies Open VSX updates one target at a time. The card keeps earlier results visible if a later target fails. For example, Windows can finish while the WSL download fails. Open **Extensions and updates** and choose **Retry** for the failed target. Worktabs checks the source and versions again before downloading. It leaves successful targets alone. If the offer changed, or the card has no retry button, choose **Check for updates** again. Expand **Error details** on a retryable failure to see the original error.

- **VS Code** shows the newest compatible version found in the desktop folders for that target. To switch to it, confirm permission below the table and select the version.
- **Open VSX** shows the current version or the result of the last check in this session. **Not checked** means there is no result yet. A dash means no compatible version was found. Opening the pane or pressing **Reload list** reads local data only.
- **Check for updates** also sends the IDs of imported extensions for the targets shown in the table to Open VSX to compare releases. Checking alone keeps each source unchanged. Select a version to switch, even when the version numbers match. If the release changes before you select it, check again. While the check runs, the button reads **Checking…** and the actions that would wait for it are disabled: **Apply updates**, **Reload list**, **Open VS Code**, the folder and VSIX selectors, and the table's version actions. Extension names still open their pages.
- A green dot beside a version means that source offers an update. Hover over the dot to see the new version. Expand the row with the chevron on the right to see available actions and bundled extensions.
- **Update to** takes the newer version from the current source. For VS Code, confirm permission below the table first. For a gallery extension marked **Available**, use **Apply updates**. **Restore** appears under the source of the saved version, which can differ from the current source. Restores from a VSIX file or an existing installation appear under the extension name. Pack members such as Codex Audio show which pack they come with. Restoring Codex skips Codex Audio, including snapshots imported from VS Code.

Worktabs does not query or download from Microsoft Marketplace APIs. **No updates found in the configured sources** is not a global freshness guarantee: unavailable desktop sources and VSIX upstream releases are not checked. `updateCheck` controls startup checks and local-source polling every minute; manual checks remain available.

## Importing and permissions

1. Under **Import into**, select this computer or a Linux architecture for WSL.
2. Select discovered desktop extensions, another VS Code extensions folder, or VSIX files. Discovery reads active `extensions.json` entries, including VS Code Insiders and `VSCODE_EXTENSIONS`, not obsolete folders.
3. Check the publisher's license and permission for code-server use. Confirm permission and press **Import selected**.

Worktabs validates ID, version, archive paths, platform, VS Code engine requirement, and required extensions. Dependencies must already be installed or included in the same batch. Language packs and the helper cannot be replaced by imports. Complete payloads, including native binaries, are kept together. A VSIX must be smaller than 2 GiB and may contain up to 50,000 entries and 4 GiB of unpacked data. Worktabs checks the directory of the archive and reads only `extension/package.json` and `extension.vsixmanifest` for metadata. Each manifest can be up to 16 MiB unpacked. When comparing an installed extension with a snapshot, Worktabs streams the files and ignores only the generated `.vsixmanifest` and the `__metadata` field in `package.json`.

Packing a large desktop extension can take a minute or more; Codex is over 1 GB because it bundles Windows and Linux binaries.

Copying is not permission to use an extension in another application. The [VS Code FAQ](https://code.visualstudio.com/docs/supporting/faq#extensions) describes Marketplace access restrictions and restrictions on Microsoft extensions. Check publisher terms too. Import support does not promise that every Marketplace extension is licensed or compatible with code-server.

## Taking releases from Open VSX

Choosing a version under **Open VSX** takes the newest compatible release for the selected target as a snapshot.

- Only releases are taken, never pre-releases, and only versions whose VS Code engine requirement accepts the running code-server. Codex numbers its pre-releases above its releases (26.5xxxx and 26.1xxx), so they are told apart by Open VSX's pre-release flag, not by the version.
- An extension built once for every platform (universal) is found too.
- The members of an extension pack come in the same batch, at the pack's version when Open VSX has it, else at their newest release. Unsupported pack members such as Codex Audio are skipped. Worktabs resolves pack members itself and disables automatic pack installation for VSIX packages in the code-server CLI. Supported pack members are updated and restored with the pack and have no source or restore choice of their own. Gallery installs by extension ID keep their dependency behavior.
- Worktabs downloads the files itself, through the system proxy, and checks each against the SHA-256 that Open VSX publishes beside it. This catches a broken or cut download, not a server that sends something else.
- The download runs before the update waits for the tabs. The update card in **Extensions and updates** shows progress and any tabs still busy. Settings stays open while updates run. Close Settings to follow the same update in the sidebar. The tabs keep running until the switch.
- When the installed ID, version, target platform and extension files match, switching sources or importing again keeps the installed folder. Worktabs checks the extension and saves the new source and snapshot. **Restore** keeps the last different version, if any.
- Worktabs allows up to 15 minutes for each extension install, including large VSIX files in WSL.

Checking for updates asks Open VSX about local gallery installs of enabled agents and the Open VSX snapshots for this computer and each prepared Linux target. Those for this computer are installed and tried like an import (see below), so a version that does not start goes back to the previous snapshot without a download. Those for WSL are prepared like a Linux import, without waiting for the tabs on Windows, and can install during the update in an idle distribution. Choosing an Open VSX release on a Linux target prepares it at once.

Update checks offer neither the extension of an agent that `agents` leaves out nor the rest of its supported extension pack. Codex Audio is always excluded, including separate imports from VS Code. The tabs do not install them then, and applying such an update would still restart every tab. An update offered before the agent was left out goes at the next check (every minute while `updateCheck` is on).

## Minimum release age

Worktabs offers and installs a release of code-server or an extension only after it has been public for a set number of days. A compromised release then has time to be noticed and withdrawn before Worktabs takes it. Worktabs picks the newest release that is at least that old, not the latest release once it is old enough. Claude Code and Codex release almost daily, so waiting for the latest release would never offer an update.

| Release | Default minimum age |
|---|---|
| Claude Code (`anthropic.claude-code`) and Codex (`openai.chatgpt`) | 2 days |
| code-server and every other extension, including the language pack | 7 days |

Agents get a short delay because updating them is how new models arrive. To change the delays, use **Settings → Extensions and updates** or set `minimumReleaseAge` in the [settings file](config.md#settings-file).

In Settings, **Waiting period after release** under **Update settings** sets the default, the **Wait** column sets each extension, and the field beside the code-server version sets code-server. Each field shows the days in effect. A field the settings file does not set is grey and shows its default in the tooltip. A field the file sets has **↺**, which removes that entry so the default applies again. Settings takes whole days from 0 to 365 and saves a change at once, keeping everything else in the settings file, including entries it cannot read. If the file has a single number, the first change writes it out as the object it stands for (`default` and both agents), so the other values stay the same. The next check and install use the new days, and they are kept after a restart. Updates of code-server and extensions that were offered with the old days are withdrawn, as is the result of a check still running; choose **Check for updates** to look again. Updates of extensions you imported by hand stay, and an update already under way goes on. Pack members follow their pack and have no field of their own.

```json
"minimumReleaseAge": { "default": 7, "code-server": 14, "anthropic.claude-code": 1 }
```

- Keys are `"default"`, `"code-server"` or an extension ID (case-insensitive). Values are days and may be fractions. Keys you leave out keep their defaults.
- A single number, such as `"minimumReleaseAge": 3`, applies to code-server and every extension.
- A value that is not a number of days zero or more is ignored and keeps the default. A typo does not turn off the delay.
- Open VSX supplies the time of each extension version. For code-server, Worktabs uses the time GitHub published the release. The build's upload must be at least as old, so a file replaced in an old release waits too.
- A release without a readable time never counts as old enough. If Open VSX or GitHub cannot be reached, the check reports the error and offers nothing from that source. Worktabs keeps the installed versions. It never falls back to the latest release.
- The age also applies to first installs. This covers a missing agent, a missing extension from `extensions` or the language pack (on this computer and in WSL), and a version you choose in the **Open VSX** column. The column shows the newest compatible release that is old enough. If no compatible release is old enough, installing fails and says so, and the column shows a dash.
- A missing extension from the gallery is installed at its newest release that is old enough. If it has no such release yet, Worktabs leaves it out and logs it. The next start tries again. `updates.log` says so separately when Open VSX has no compatible release of it at all. In WSL, an extension that Windows already has is installed at the Windows version.
- **Settings → Extensions and updates** shows why such an extension is missing, in its row, for the computer or WSL target that left it out. **Waiting N days after release** means it is held back, with the date of the first start that installs it. **Not on Open VSX** means Open VSX has no release of it for that platform and VS Code version. The reason goes once the extension is installed.
- If the lookup or the install of such an extension fails, Worktabs records the error for that computer or WSL target, with the WSL distributions it failed in, and goes on with the other extensions. code-server starts and tabs open as usual. A red card in the sidebar lists the extensions that could not be installed and where. **Extensions and updates** on it opens Settings, and **×** hides it until another install fails. The card goes once none is left. In Settings the row shows **Could not install** with the error on one line. Paths, URL credentials and queries, and values that look like tokens or passwords are left out of it and of `updates.log`. **Retry** installs the extension again as a start would: in WSL at the version this computer has, otherwise past the minimum age, so it may turn out held back. For a WSL target it installs only in the distributions where it failed, so open a WSL tab of one of them first. SSH hosts are not retried from here and only log their failures. The record lives until Worktabs quits, and goes once the extension is installed (in WSL, in every distribution where it failed), a later lookup holds it back, or it is taken out of `extensions`. Saving Settings no longer fails because of such an extension.
- Other failures still stop startup as before. A missing code-server or claude wrapper, or a snapshot whose saved package fails its check, stops it before any install. When the helper extension, a snapshot (agents and imports) or a VSIX file in `extensions` fails to install, Worktabs first tries the remaining extensions, then shows **Could not install the extensions** with each of these failures. A WSL tab fails the same way.
- To skip the wait once, expand a held-back row and choose **Install *version* without waiting**. Worktabs checks that the version is still the newest compatible release, then installs it as a start would, from the gallery with what it needs. For a WSL target, it installs in each WSL distribution of that target that is ready. The settings file stays unchanged, so later updates of the extension wait as usual. To stop waiting for that extension altogether, set its **Wait** field to `0` (the row says so).
- After **Check for updates**, an extension in use from Open VSX (or a gallery install of an agent) whose newest compatible release is still waiting shows the waiting version. In **Compare**, expand the row to see when it was published and when it becomes an ordinary update. **Install *version* without waiting** installs that version for that computer or WSL target only, as an update from Open VSX would, with the same compatibility and checksum checks, and its pack members at its version. Other extensions keep their ages, and the settings file stays unchanged whether the install succeeds, fails or is cancelled. Any newer release still waits as usual. If the extension has an ordinary update too, it stays in the **Open VSX** column. If a newer release appeared since the check, or the extension now comes from VS Code or a VSIX file, Worktabs refuses, reads the list again and asks you to check again. It never switches an import from VS Code or a VSIX file to Open VSX by itself. code-server has no early install: set its days to `0` instead.
- Updates and repairs of gallery extensions install the exact version that was offered or that is broken.
- `updates.log` names a newer release that is held back and the release offered instead.
- Pack members of a snapshot from Open VSX (agents and the **Open VSX** column) use their pack's minimum age. A member comes at the pack's version only when that member release is old enough. Otherwise Worktabs takes the member's newest release that is old enough.

**Known gap: dependencies of gallery extensions.** With a minimum age, Worktabs pins only the gallery extension itself. code-server then installs the extension's dependencies and pack members as usual, at their latest releases, and skips any that Open VSX does not have. For example, `ms-python.python` installs without Pylance, which is not on Open VSX. Pinning every dependency would mean resolving them in Worktabs instead of code-server, and one missing or new dependency would then block the extension. Agent extensions are not affected: Worktabs installs them and their pack members from snapshots, each checked by its own release time.

**Existing installs.** The delay applies from this version on, without any change to the settings file. Nothing is removed or downgraded. A release newer than your installed version is offered once it is old enough. If you already run a release newer than the one the delay picks, Worktabs offers nothing until a newer release is old enough. To keep the previous behavior and take new releases at once, set `"minimumReleaseAge": 0`.

**Urgent fixes.** When waiting is the larger risk, for example for a security fix, set the age of that one extension (or `"code-server"`) to `0`. Restart Worktabs, choose **Check for updates** and apply the update. Then remove the exception so later releases wait again. Exceptions apply to the whole extension, not to one version.

### Checksums and signatures

- Open VSX downloads are checked against the SHA-256 that Open VSX publishes for each version and target platform ([Taking releases from Open VSX](#taking-releases-from-open-vsx)).
- code-server downloads are checked against a SHA-256. An update uses the digest GitHub reported for the build when the check chose the release. The first download of the version Worktabs is tested with uses digests built into Worktabs. Other downloads, such as the Linux build for WSL after an update, read the digest from the release on GitHub. With a minimum age, a release whose build has no digest on GitHub is not offered as an update. A mismatch deletes the download and stops the update or start with an error. The installed code-server stays in place.
- GitHub uploads a release's builds before the release is published. If a build was uploaded later and is younger than the code-server minimum age, Worktabs refuses the download until it is old enough. A replaced file must wait like a new release.
- If Worktabs has to ask GitHub and cannot (for example, when GitHub rate-limits an address that is not signed in to `gh`), the download continues unchecked. The digest would come from the same GitHub that serves the file, so refusing the download would only keep code-server from starting. A release with no digest on GitHub also continues unchecked. `updates.log` records both cases.
- code-server downloads extensions other than the agents', such as the language pack and IDs in `extensions`, from the gallery. Worktabs does not check their hashes. It pins the extension itself to a release that is old enough, but not what it needs ([known gap](#minimum-release-age)).
- Checksums and signatures come from the same server as the download. They detect damaged or substituted downloads, not a compromised registry or release. The minimum age covers compromised releases. Worktabs does not yet verify Open VSX signatures (`.sigzip` with the publisher's public key) or GitHub artifact attestations. Verifying signatures would need a separate verifier, and it would not catch a release published with valid credentials.

Rollback uses what Worktabs already keeps. Each extension snapshot keeps one previous snapshot for **Restore** ([Applying and restoring](#applying-and-restoring)). After an update, Worktabs also keeps the previous code-server release on disk ([usage.md](usage.md#updating-code-server-and-extensions)).

## Applying and restoring

Local imports are immutable cached snapshots with SHA-256 hashes. Updates wait for Claude and Codex turns to finish and edits to be saved, then restart idle tabs. An extension update may bypass the Codex proxy, so a tab where Codex has started but its proxy has not reported in must be closed first; the sidebar names it. The proxy is set up wherever the Codex extension is installed, also when `agents` leaves Codex out, so such a tab is rare. A Codex status that Worktabs does not know counts as working. The sidebar can cancel a waiting update. Before changing shared extensions, Worktabs stops idle instances and blocks new starts.

An update of one agent's extensions alone to newer versions (Codex) waits only for the tabs where that agent works or waits for approval, and for the Codex tabs that must be closed. A tab busy with anything else (a Claude turn, unsaved edits) goes on running the old version. Once the new version is installed and tried, the idle tabs restart on it, and each busy tab restarts when it is idle; the update card names those still to restart. The old version stays on disk until the last of them has restarted. If the new version does not start and the update goes back, the busy tabs are waited for after all, as the previous version replaces the folder they run. Other updates (code-server, gallery extensions, several agents' extensions together, going back to an older version) wait for every busy tab, as before.

After installation, a hidden local workbench checks startup and extensions that declare startup activation. When an install, update, repair or restore affects an agent, Worktabs opens that agent's chat. It checks that the chat starts within 60 seconds and that VS Code still responds. A change to both agents checks both chats. If installation or this probe fails, Worktabs reinstalls previous versions and removes new additions. If a different build of the same version fails, code-server cannot reinstall it in that session. Restart Worktabs before retrying. This does not test every command, login flow, or chat response. **Restore** reinstalls the preceding cached snapshot without downloading, preserving its recorded source. The registry keeps one previous snapshot per extension. Older snapshots, and those of an import that failed, are deleted when an import ends and when Worktabs starts.

## Interrupted installs

Worktabs warns before quitting during an extension install. On the next start it checks the manifests of listed local extensions and reinstalls missing configured extensions from their saved snapshots or configured sources. **Settings → Extensions and updates** marks broken entries so you can reinstall them and still update other extensions. It also lists temporary folders named with a dot and a UUID found at startup. Worktabs leaves those folders alone because an installer may still be using them.

If a local extension is still marked **Broken**, choose **Repair** on its row. Worktabs waits for busy tabs, reinstalls the same version and checks it before restarting the tabs. An import or an Open VSX snapshot uses the saved package. A configured gallery extension requests the exact version from the gallery. The source and **Restore** stay unchanged. If extension installation blocked startup, Worktabs checks the remaining prerequisites again. After a successful repair you can retry a failed tab without restarting Worktabs.

Repair needs a matching snapshot record or a known gallery source and version. If the button is absent, use the original VSIX or re-import from VS Code. If the saved package fails verification or the exact version is unavailable, the sidebar reports the failure. Worktabs never substitutes the latest release during repair.

## Proxies that inspect HTTPS

Some company networks have a proxy that re-signs HTTPS certificates with the company's own root CA. code-server's Node normally trusts only its own list of CAs, so it rejects those certificates ("self-signed certificate in certificate chain"). Worktabs starts code-server with `NODE_USE_SYSTEM_CA=1`, so its Node also trusts the CAs in the OS certificate store (the Windows store, or the macOS keychain). If you set `NODE_USE_SYSTEM_CA` yourself, Worktabs keeps your value. `NODE_EXTRA_CA_CERTS` is passed on too.

In WSL, Node reads the distribution's own store (`/etc/ssl/certs`), not the Windows one. Install the root CA there (for example, with `update-ca-certificates` on Ubuntu).

## WSL

Import matching Linux or universal extensions separately for `linux-x64` or `linux-arm64`. Windows imports are never copied to WSL. During an update, Worktabs installs prepared snapshots and the helper in matching WSL distributions that already have an agent connected and no tabs running or starting. This can make the update longer and the first tab faster. Worktabs skips stopped distributions and SSH hosts. Each new tab checks the installed versions and retries missing packages. The table shows the prepared version, not a verified live WSL installation. WSL failures do not yet automatically roll back snapshots; **Restore** can restore an existing previous snapshot. Transactional WSL probing and removal of a first import remain follow-up work.

Worktabs prepares each enabled agent for the distribution's architecture when a WSL tab starts. It uses the Linux release or a compatible universal build. The local chat check covers only this computer. Other app-managed extensions retain Windows-version synchronization where applicable.

## Embedded gallery

The embedded Open VSX gallery is available for installing unrelated extensions. Worktabs-managed extensions (configured extensions, imported snapshots, agent extensions and their pack members, and the helper) are limited to their installed versions through VS Code's `extensions.allowed` setting. Missing managed agents cannot be installed through the editor; use Worktabs to install or repair them. Restart an existing tab after changing managed versions to refresh its allowed list.

Editor automatic updates remain disabled because the extensions directory is shared. Worktabs continues to offer updates. The version list does not distinguish sources of the same version.

This is a management policy, not a security sandbox. Manual settings or filesystem edits can change shared extensions. The limits cannot be turned off. The gallery is never redirected to Microsoft Marketplace.
