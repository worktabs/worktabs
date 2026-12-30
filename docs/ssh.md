# Open repositories over SSH

**English** | [日本語](ja/ssh.md)

Worktabs can run a tab on Linux over OpenSSH. The host can be a WSL distribution on this PC, WSL on a different PC or a Linux server. The editor, terminal, Git, extensions and agent CLIs run on that host. Each repository row shows the SSH alias.

## Set up a host

Use a trusted host with an x64 or arm64 Linux environment supported by code-server, a POSIX-compatible login shell, Git, tar and `flock` from util-linux. The filesystem under `~/.worktabs/ssh` must support exclusive directory locks. Its SSH server must allow local forwarding to Unix sockets (`AllowStreamLocalForwarding local` or `yes`). OpenSSH also refuses these forwards when `AllowTcpForwarding` is `no` or `remote`, or `DisableForwarding` is `yes`. Keep non-interactive shell startup silent. Worktabs uses the OpenSSH client on your computer.

For WSL on this PC, start with [Connect to WSL on this PC](#connect-to-wsl-on-this-pc). A server that listens on a port must be running and reachable. You can close a terminal window if the server stays running. Shutting down WSL stops the connection. For another PC, use an SSH address that already reaches the Linux shell on that PC. A connection to a Windows shell will not work.

Give each destination a separate alias in `~/.ssh/config` on the computer running Worktabs. Replace the example names, addresses, ports and users with your own. The first example assumes the local distribution already accepts SSH on port 2222.

```sshconfig
Host wsl-here
    HostName 127.0.0.1
    Port 2222
    User dev

Host wsl-lab
    HostName lab.example.org
    Port 2222
    User dev

Host build-linux
    HostName build.example.org
    User dev
```

Use aliases starting with a letter or digit and containing only letters, digits, dots, underscores and hyphens. Worktabs uses lowercase aliases. Keep interactive commands and additional forwarding rules out of these entries.

First connect in a terminal and verify the host key with the host owner. Check that `ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes wsl-here uname -s` prints `Linux` without prompting. Repeat for each alias you use. Worktabs requires a known host key and non-interactive authentication, for example a key available through your SSH agent. It does not prompt for passwords or forward your agent.

## Connect to WSL on this PC

Choose a path by whether Windows can already connect to the distribution over SSH. Run the Windows commands in PowerShell, which uses the same OpenSSH client as Worktabs. Both paths end with the same alias check as above and the shared steps in [Add repositories](#add-repositories).

### Windows can already connect

If `ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes <alias> uname -s` prints `Linux` for an existing alias, use that alias. You can skip the dedicated server, keys, `launch` script and `ProxyCommand` below. If you connect with an address such as `ssh -p 2222 dev@127.0.0.1`, give it an alias like `wsl-here` in the example above. Use `127.0.0.1` and the port the server actually listens on. In the distribution, `ss -ltn` lists the listening ports.

Check that the server allows the forwarding described in [Set up a host](#set-up-a-host). For the system server, `sudo sshd -T | grep -Ei 'forwarding'` in the distribution shows the effective values.

### No SSH server is listening

This setup needs no administrator rights on Windows, no listening port and no service. In WSL it runs as your user without `sudo`. For each connection, OpenSSH runs `wsl.exe` as a `ProxyCommand`. That starts a private `sshd -i` as your WSL user, which talks over standard input and output and exits with the connection. It uses its own host key and `authorized_keys` and leaves your existing SSH files alone. The commands are for Ubuntu 24.04. Replace `Ubuntu-24.04` with the name from `wsl.exe -l -v` and `dev` with your WSL user name (`whoami`).

1. In the distribution, download and unpack OpenSSH server into `~/.worktabs-sshd` without installing it, and create a host key. If `apt-get` cannot find the packages, the package lists are out of date. Refreshing them with `sudo apt update` is the only step that needs root.

   ```sh
   mkdir -m 700 ~/.worktabs-sshd && cd ~/.worktabs-sshd
   apt-get download openssh-server libwrap0
   for f in ./*.deb; do dpkg-deb -x "$f" root; done
   ssh-keygen -q -t ed25519 -N '' -f host_ed25519_key
   ```

2. Still in `~/.worktabs-sshd`, create the server settings and a `launch` script that finds the unpacked libraries. `LD_LIBRARY_PATH=$(echo root/usr/lib/*-linux-gnu) ldd root/usr/sbin/sshd | grep 'not found'` should print nothing. If it lists a library, download and unpack its package the same way.

   ```sh
   cat > sshd_config <<EOF
   HostKey $HOME/.worktabs-sshd/host_ed25519_key
   AuthorizedKeysFile $HOME/.worktabs-sshd/authorized_keys
   PasswordAuthentication no
   KbdInteractiveAuthentication no
   AllowStreamLocalForwarding local
   AllowAgentForwarding no
   X11Forwarding no
   EOF
   cat > launch <<'EOF'
   #!/bin/sh
   d="$HOME/.worktabs-sshd"
   LD_LIBRARY_PATH=$(echo "$d"/root/usr/lib/*-linux-gnu) exec "$d/root/usr/sbin/sshd" -i -f "$d/sshd_config"
   EOF
   chmod 700 launch
   ```

3. On Windows, create a key for this connection. Press Enter at the passphrase prompts, or set a passphrase and add the key to the OpenSSH agent.

   ```powershell
   New-Item -ItemType Directory -Force "$env:USERPROFILE\.ssh" | Out-Null
   ssh-keygen -t ed25519 -f "$env:USERPROFILE\.ssh\worktabs_wsl"
   ```

4. In the distribution, allow that key. Replace `<you>` with your Windows user folder name.

   ```sh
   cp /mnt/c/Users/<you>/.ssh/worktabs_wsl.pub ~/.worktabs-sshd/authorized_keys
   chmod 600 ~/.worktabs-sshd/authorized_keys
   ```

5. Add the alias to `~/.ssh/config` on Windows. It has no `HostName` or `Port` because OpenSSH never opens a network connection. `wsl.exe` runs as the default user of the distribution, so `User` must be that user. A server started this way cannot log in as anyone else.

   ```sshconfig
   Host wsl-here
       User dev
       IdentityFile ~/.ssh/worktabs_wsl
       IdentitiesOnly yes
       ProxyCommand wsl.exe -d Ubuntu-24.04 --exec /home/dev/.worktabs-sshd/launch
   ```

6. Run `ssh wsl-here uname -s` once. Before accepting the host key, compare its fingerprint with `ssh-keygen -lf ~/.worktabs-sshd/host_ed25519_key.pub` in the distribution. Then run the non-interactive check from [Set up a host](#set-up-a-host).

Worktabs starts the distribution when it connects. Each connection runs its own server, which exits when the connection closes.

If the distribution already has OpenSSH server installed (`/usr/sbin/sshd` exists) but nothing listens, reuse it instead of unpacking another copy. From steps 1 and 2, run only the `mkdir`, `ssh-keygen` and `sshd_config` commands. The server needs its own host key because the system host keys are readable only by root. Then point `ProxyCommand` at the installed server.

```sshconfig
    ProxyCommand wsl.exe -d Ubuntu-24.04 --exec /usr/sbin/sshd -i -f /home/dev/.worktabs-sshd/sshd_config
```

To use your existing `~/.ssh/authorized_keys` in WSL, remove the `AuthorizedKeysFile` line. If that file already allows a key on Windows, skip steps 3 and 4 and set `IdentityFile` to that key. Do not add `Port`. With `sshd -i` the server uses standard input and output, and setting `Port` alone does not create a listener.

To undo this setup, remove the `Host wsl-here` entry from `~/.ssh/config` and run `ssh-keygen -R wsl-here` on Windows. This removes only that host key from `known_hosts` and keeps the previous file as `known_hosts.old`. Delete `worktabs_wsl` and `worktabs_wsl.pub` from your Windows `.ssh` folder. In the distribution, run `rm -rf ~/.worktabs-sshd`. Worktabs keeps its editor files for the alias under `~/.worktabs/ssh/wsl-here`. Delete that folder after removing the repositories from the settings file if you no longer need them. Other files in either `.ssh` folder stay unchanged.

## Add repositories

Choose **Worktabs settings** → **Open settings file**. Merge the entries you need into the [settings file](config.md#settings-file), preserving existing entries you want to keep. Restart Worktabs.

```json
{
  "repoSources": ["ghq"],
  "repos": [
    "ssh://wsl-here/home/dev/projects/docs",
    "ssh://wsl-lab/home/dev/projects/frontend",
    "ssh://build-linux/home/dev/projects/api"
  ]
}
```

- Give each Git repository's absolute Linux path. Write spaces literally. Keep the user, port and key location in your OpenSSH configuration.
- To list all repositories under ghq's roots on a host, check it under **SSH hosts** in **Settings > Locations** ([usage.md](usage.md#choosing-the-sources)), or add a source such as `"ssh:build-linux"` to `repoSources`. The page offers the `Host` entries of `~/.ssh/config` without wildcards, following `Include`. Worktabs passes one `sh` script over SSH each time. It runs `ghq list --full-path` when ghq is installed there. Otherwise it finds the repositories under ghq's roots there (`GHQ_ROOT`, otherwise every `ghq.root`, otherwise `~/ghq`, plus the `ghq.<url>.root` folders), as on Windows ([usage.md](usage.md#repositories)). Nothing is installed or written on the host, which needs only `sh`, `find` and `git`. Explicit entries in `repos` work without ghq or a scan.
- The example keeps local ghq and reads no WSL distro directly. For SSH only, set `repoSources` to `[]` or list only SSH sources. The sidebar may still ask whether to scan each installed WSL distro ([wsl.md](wsl.md#opening-them)). Choose "Don't scan" to keep it out. Close existing direct WSL tabs and remove any direct WSL paths from `repos` before restarting if you want to avoid opening WSL directly. To keep both connection methods, include `"wsl:<distro>"` too.
- Only configure trusted hosts. Worktabs can connect on startup, tab restore or repository refresh. It uses the host's Git credentials and GitHub CLI sign-in. Sign in to Claude Code or Codex on the host where you use it.

## Open and reconnect

Expand the repository and select a worktree. On first use Worktabs transfers the Linux code-server build, helper and selected extensions over SSH. This may take several minutes. The installation and tab settings live under `~/.worktabs/ssh/<alias>` on the host. On connection Worktabs makes this directory private and removes group and other access from existing tab settings. Each tab forwards a client loopback port to a private Unix socket on the host. Worktabs checks the signed-in editor page before opening the tab. No shared drive or public code-server endpoint is needed.

Worktabs locks each editor profile before writing its settings. If a previous session still owns the profile, Worktabs waits briefly and then reports that the tab is already in use. Close the previous session or wait for it to end before choosing **Restart**. Close old SSH tabs before upgrading from a version without this lock. An editor started by that version cannot signal that it still owns the profile.

If the connection drops, restore connectivity and choose **Restart** in the tab menu. By default a lost connection can end terminals and agent processes. Refresh the repository list to retry ghq discovery.

## Keep jobs running after disconnect

To leave an editor and its jobs running when your computer sleeps, disconnects or quits Worktabs, opt in for an existing SSH alias. On the Linux host, check that `systemctl --user is-active default.target` reports `active` and `loginctl show-user "$(id -u)" -p Linger` reports `Linger=yes`. The host needs `systemd-run --user` and a private user runtime directory. If lingering is off, ask the host administrator whether the account can keep running after logout. Worktabs leaves host policy unchanged and reports a startup error when the service cannot run.

Merge the following entry into the [settings file](config.md#settings-file) and restart Worktabs. Keep the alias in `repoSources` or a repository path in `repos`.

```json
{
  "persistentSshHosts": ["build-linux"]
}
```

Worktabs starts one transient user service per alias, with a private control socket. Only one client can attach at a time. A separate key for each alias lives under `ssh-owners` in the local app data directory. Keep that directory private. After a disconnect, reopen the same tab from the same installation, or choose **Reconnect** in the disconnected tab’s menu. Worktabs verifies the folder and editor profile and uses the running editor's original session. If the previous SSH connection is still active, wait for it to end and try again.

In a trusted workspace, the terminal panel’s **+** opens a **Worktabs SSH** terminal. The shell starts in the tab’s folder using the Linux account’s default shell. Reopening the tab restores each running shell and replays up to 256 KiB of recent text per terminal, even if the local port changed or the editor restarted. The service keeps up to 32 terminals per tab in memory. For complete logs, write output to a file on the host.

Worktabs temporarily sets the tab’s default Linux terminal profile. Terminals started with another profile, tasks and terminals created by other extensions follow their own lifecycle. Full-screen applications may need a redraw after reconnecting.

In the Codex extension, start a conversation as usual. If the bundled Codex app-server supports Unix sockets, the editor keeps it running when you quit Worktabs, lose the SSH connection or restart the extension host. Reconnect to the same tab and open the original conversation to see progress and respond to pending approvals. Worktabs never resends your prompt or approves a request for you.

Suspending, restarting or stopping the editor ends its Codex server. Older Codex versions without Unix socket support and other chat extensions follow their own lifecycle.

**Kill Terminal** ends just the selected shell. **Stop and close** ends the editor and all its shells, including after a disconnect. If Worktabs cannot confirm the stop, it keeps the tab so you can reconnect and retry. Suspending or restarting a connected editor stops its own processes but leaves Worktabs SSH shells on the host. Host shutdown, reboot or termination of the service ends the jobs. Idle suspension skips these tabs. Extension replacements wait until there are no editors running on that alias. To disable persistence, close the tabs first, remove the alias from `persistentSshHosts` and restart Worktabs.

If you lose the local key or cannot reconnect, you can stop **all** Worktabs editors and jobs for that alias on the host. Run this as the SSH user, replacing `build-linux` with your alias and `<build>` with an installed code-server directory name.

```sh
cd ~/.worktabs/ssh/build-linux
ls code-server
./code-server/<build>/lib/node bin/wsl-agent.js stop-supervisor
```

### Keep the whole editor open on Linux (experimental)

For a Claude Code or Codex conversation that must keep its original approval controls, run the tab’s browser on Linux from the start. The Linux host needs no desktop. Allow enough memory for a browser per open tab, install fonts for your languages, and keep the Chromium sandbox available.

Worktabs uses `chromium`, `chromium-browser` or `google-chrome` on the user service’s PATH first. If none is present, opening a new hosted tab downloads the pinned [Chrome Headless Shell](https://googlechromelabs.github.io/chrome-for-testing/) for Linux x64 or arm64 on the client (about 125 MB). Allow `storage.googleapis.com` through the client’s network policy. Worktabs streams the archive over SSH, checks its size and SHA-256 on the host and extracts it with code-server’s Node under `~/.worktabs/ssh/<alias>/browsers/`. Allow about 450 MB of free space for installation. No sudo or system package changes are involved.

The same build is reused on later starts. A Worktabs update can pin a newer build, installed alongside previous versions. Reconnecting to a running editor keeps its original browser. If Worktabs reports an older service, save work, stop and close the alias’s tabs, quit Worktabs and give the idle service 30 seconds to exit before reopening. To reclaim space, remove unused build directories only after all hosted tabs for the alias are stopped.

If the download fails, retry opening the tab. On minimal hosts, the browser may need additional shared libraries or permission to use its sandbox. Ask the administrator to supply these dependencies or install the distribution’s Chromium package. Worktabs never disables the sandbox.

Save your work and use **Stop and close** for the alias’s running tabs before changing modes. Add the alias to both settings, keep your repository entries and restart Worktabs.

```json
{
  "persistentSshHosts": ["build-linux"],
  "hostedSshHosts": ["build-linux"]
}
```

Open the extension’s chat as usual. After quitting or losing SSH, reconnect to the same tab to see the live conversation, including unanswered questions. Only the viewer disconnects. Worktabs never clicks a choice or replays an input. If the connection drops as you submit something, check the conversation before acting again.

### Work in a hosted tab

- Use **Chat** and **Code** in the title bar to switch layouts, including when you alternate between local and hosted tabs. The editor follows the client’s light or dark preference when automatic color detection is on. You can still choose a fixed theme in **Appearance**.
- Compose Japanese text in the editor. Windows handles conversion. If the viewer cannot locate the caret inside an extension, the candidate window uses the last click position. Click the input field to move it.
- Use **Ctrl+C** to copy selected text and **Ctrl+V** to paste text or a screenshot. A chat must accept image attachments to receive a screenshot. A transfer supports up to 1,048,576 UTF-16 code units of text or an 8 MiB PNG. Worktabs sends clipboard data only when you copy or paste. File transfers and copying images from Linux are unavailable.
- A running editor keeps its original SSH service across upgrades. If you reconnect to a service from 0.41.0, save your work before switching to the new controls. Use **Stop and close** on every tab for that host, quit Worktabs, wait 30 seconds and reopen the tabs. Stopping a tab ends the running editor.
- The viewer sends input over SSH and receives JPEG frames up to 2560 × 1600. A visible tab requests at most about 15 frames per second, less over slower links. Unchanged frames skip the image transfer. Scrolling and video can use substantial CPU and bandwidth. Separate browser windows and features that inspect local chat frames are unavailable in this mode.
- Use a trusted Linux host. Network requests made by the remote browser originate on that host, outside Worktabs’ local Electron network rules and reporting. The browser uses a private temporary profile and connects through a loopback port. Browser control stays on a private pipe.
- **Stop and close**, suspension or editor restart ends the browser and deletes its temporary profile. Worktabs warns before stopping the hosted editor because the viewer cannot tell which files are unsaved. Browser or extension failure, service termination and a host restart can interrupt work. To return to the usual viewer, stop and close the tabs, remove the alias from `hostedSshHosts` and restart Worktabs.

## Current limits

- Add SSH hosts and existing repositories in the settings file. To clone a new repository on the host, use Git there and add its path or refresh ghq.
- Explorer and Finder cannot open remote paths. Use **Copy Linux path** for a remote terminal.
- Harness does not scan remote instruction files or launch visualizers over SSH. Forward development server ports separately when needed.
- As with other Worktabs repository lists, avoid paths on one host that differ only in letter case.
