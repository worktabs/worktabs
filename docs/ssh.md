# Open repositories over SSH

Worktabs can run a tab on Linux over OpenSSH. The host can be a WSL distribution on this PC, WSL on a different PC or a Linux server. The editor, terminal, Git, extensions and agent CLIs run on that host. Each repository row shows the SSH alias.

## Set up a host

Use a trusted host with an x64 or arm64 Linux environment supported by code-server, a POSIX-compatible login shell, Git and tar. Its SSH server must allow local forwarding to Unix sockets (`AllowStreamLocalForwarding local` or `yes`). Keep non-interactive shell startup silent. Worktabs uses the OpenSSH client on your computer.

The target WSL distribution and its SSH server must be running and reachable. You can close a terminal window if the server stays running. Shutting down WSL stops the connection. For another PC, use an SSH address that already reaches the Linux shell on that PC. A connection to a Windows shell will not work.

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
- To list all repositories managed by ghq on a host, add a source such as `"ssh:build-linux"` to `repoSources`. Worktabs runs `ghq list --full-path` there. Explicit entries in `repos` work without ghq.
- The example keeps local ghq and turns off automatic WSL discovery. For SSH only, set `repoSources` to `[]` or list only SSH sources. Close existing direct WSL tabs and remove any direct WSL paths from `repos` before restarting if you want to avoid opening WSL directly. To keep both connection methods, include `"wsl"` too.
- Only configure trusted hosts. Worktabs can connect on startup, tab restore or repository refresh. It uses the host's Git credentials and GitHub CLI sign-in. Sign in to Claude Code or Codex on the host where you use it.

## Open and reconnect

Expand the repository and select a worktree. On first use Worktabs transfers the Linux code-server build, helper and selected extensions over SSH. This may take several minutes. The installation and tab settings live under `~/.worktabs/ssh/<alias>` on the host. On connection Worktabs makes this directory private and removes group and other access from existing tab settings. Each tab forwards a client loopback port to a private Unix socket on the host. Worktabs checks the signed-in editor page before opening the tab. No shared drive or public code-server endpoint is needed.

If the connection drops, restore connectivity and choose **Restart** in the tab menu. A lost connection can end terminals and agent processes. Refresh the repository list to retry ghq discovery.

## Current limits

- Add SSH hosts and existing repositories in the settings file. To clone a new repository on the host, use Git there and add its path or refresh ghq.
- Explorer and Finder cannot open remote paths. Use **Copy Linux path** for a remote terminal.
- Harness does not scan remote instruction files or launch visualizers over SSH. Forward development server ports separately when needed.
- As with other Worktabs repository lists, avoid paths on one host that differ only in letter case.
