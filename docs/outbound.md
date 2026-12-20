# Outbound rules

Outbound rules decide which destinations the app, a repository or a worktree may connect to. This page defines how they behave. The planned work is tracked in [#369](https://github.com/worktabs/worktabs/issues/369).

**Status:** the rules apply to the requests Electron sends and to the links Worktabs opens in the browser (see [Electron](#electron)). There is no view of the activity and no place to approve a connection yet ([#372](https://github.com/worktabs/worktabs/issues/372)). Workloads (code-server, extensions, agents, terminals) are not covered yet ([#373](https://github.com/worktabs/worktabs/issues/373) to [#377](https://github.com/worktabs/worktabs/issues/377)).

## Modes

| Mode | New destination | Explicit deny | Explicit allow |
|---|---|---|---|
| Monitor | Allowed | Allowed, recorded as "would be denied" | Allowed |
| Standard | Allowed | Denied | Allowed |
| Strict | Asks, when the source can be asked about; denied otherwise | Denied | Allowed |
| Offline | Denied | Denied | Allowed only for internal addresses |

- **Monitor is the default.** Existing users and users without a rules file get it. It blocks nothing and changes no behavior. Each decision records the result the rules would have given in Standard.
- In every mode the tab's own local services are allowed (see [Local services](#local-services)). Explicit deny rules do not apply to them.
- Offline keeps traffic on this machine and the local network. Allow rules for public destinations and one-time approvals are ignored in Offline.
- Known threats and other warning signs are added to Standard in [#378](https://github.com/worktabs/worktabs/issues/378).

## Scopes and conflicts

Rules and modes apply to the app, to a repository or to a worktree. The most specific scope wins: worktree, then repository, then app.

- **Mode:** a connection gets the mode of its worktree if one is set, else its repository's, else the app's.
- **Rules:** the first scope with a matching rule decides. Within that scope, a deny wins over an allow. Adding an allow next to a deny never undoes the deny. A worktree's allow does override a repository or app deny, so one worktree can reach a registry that the others cannot.

Each connection has a source:

- **Workload:** code-server, an extension host, an agent, a terminal or their child processes, and a Worktabs job for one worktree, such as a fetch. It has the scope it was started in, so a command that keeps running after you switch tabs keeps its own worktree.
- **App:** Worktabs itself, such as its pages, update checks and jobs that belong to no worktree.
- **Unknown:** anything that cannot be attributed. It gets only the app's mode and rules, never those of the tab in front, and it is never asked about. In Strict it is denied unless an app rule allows it.

## Matching

A rule names one destination and an action, `allow` or `deny`.

- `host`: an exact name (`registry.npmjs.org`), the names under a domain (`*.example.com`, which does not include `example.com` itself), or an IP address. Names are compared in one spelling: lower case, without a trailing dot, with international names as punycode. IPv4 is written in dotted decimal and IPv6 in canonical form without brackets. `127.1` and `0x7f.0.0.1` are read as `127.0.0.1`, as Chromium reads them.
- `cidr`: an IPv4 or IPv6 range (`192.168.10.0/24`, `2001:db8::/32`) or one address. A range with host bits set, such as `10.0.0.1/8`, is reported as an error.
- `protocols` (optional): `http`, `https`, `ws`, `wss`, `tcp` and `udp`. Leave it out for all of them.
- `ports` (optional): ports and `from-to` ranges. Leave it out for all of them.

Addresses:

- A caller that connects by itself resolves the name once and passes the addresses. Each address is judged separately, and the decision returns only the allowed ones. The caller connects to those addresses, so a second lookup cannot swap in another one (DNS rebinding).
- Some callers cannot know the address before connecting, such as Chromium, which resolves names itself. Their decisions are marked `unresolved`, and range rules and internal address checks cannot apply. The coverage report must show this gap.
- **Internal addresses** are loopback, private (RFC 1918), carrier-grade NAT (`100.64.0.0/10`), link-local, multicast, broadcast, unspecified, IPv6 unique local (`fc00::/7`), these special-purpose IPv4 ranges: `0.0.0.0/8`, `192.0.0.0/24`, the three documentation ranges, `198.18.0.0/15`, `192.88.99.0/24` and `240.0.0.0/4`, and this machine's own addresses. The IPv4 inside an IPv4-mapped, IPv4-compatible, NAT64 (`64:ff9b::/96`) or 6to4 (`2002::/16`) address is judged as IPv4, both for internal addresses and for `cidr` rules. The list follows wslproxy's destination filter and does not cover all of RFC 6890.
- In Strict and Offline, a `host` allow rule covers only public addresses. A name that resolves to an internal address needs `"internal": true` on its rule, or a `cidr` rule for that address. Otherwise, any public name pointed at `127.0.0.1` would pass.
- A redirect is decided again for its new destination. An allow rule or approval for the first URL does not carry over to the next hop, and neither does the protocol. A redirect from `https` to `http` is a different destination.

## Local services

A tab needs some local connections to work, such as its code-server, the helper extension and the hook server. Worktabs passes these as exact endpoints (host and port, optionally protocol), and they are allowed in every mode. A name must still resolve to this machine. Without resolved addresses, only `localhost` and the names under it count, since they always mean loopback. No other local address, port or local network is exempt.

## Upstream proxies

You may send traffic through a proxy of your own, such as a corporate proxy or a separate app that makes the real connections. For example, WSL tools can point `http_proxy`, `https_proxy` and `ALL_PROXY` at a Windows app on `127.0.0.1:3128` with mirrored networking, or on the Windows host's vEthernet (WSL) address with NAT.

- Worktabs never sets, removes or rewrites your proxy variables, `no_proxy`, or system proxy settings.
- Declare the proxy in the rules file (`proxies`, a host and a port). A connection to that exact endpoint is then not judged as a connection to an internal address. Otherwise every connection through it would stop in Strict and Offline. The declaration does not allow everything the proxy relays either:
  - When the caller sees where the proxy is asked to connect before the request reaches it (a `CONNECT` line or an absolute URL), the rules decide that target as if it were reached directly. The proxy resolves the target, so its addresses are never known, and the decision is marked `unresolved`.
  - When the caller sees only the connection to the proxy, a rule on the proxy endpoint itself decides. Otherwise Monitor and Standard allow the connection. Strict denies it (`proxy-target-unknown`) and does not ask, because an approval would cover whatever the proxy relays. Offline denies it, since the proxy leads out.
- Any other address and port on the same machine is still an ordinary destination.
- Decisions for these connections are marked `via: upstream-proxy`, and coverage reports them as a handoff to another app.
- A NAT vEthernet address can change when WSL restarts. Update the declared address when it does.

## Approvals

In Strict, a connection from a known source to a new destination asks the user. Allowing it once creates a one-time approval:

- It is for one destination (protocol, host and port) from one scope in one launch of a workload, until it expires.
- The first connection that uses it consumes it. Another scope, another launch of the same workload, another port or a redirect does not match it.
- It never opens an internal address, and an explicit deny still wins.
- Approvals for a launch are dropped when it ends. An approval that expired or was dismissed grants nothing.
- Only Worktabs' own UI grants approvals. Nothing a workload sends, prints or writes can create one.

## Coverage

The mode you ask for is separate from what an environment can apply. Each way out of an environment (Electron's requests, or a terminal in a WSL worktree, for example) reports a level:

- `enforce`: decides every connection of the workload it covers, so a denied connection sends nothing. Examples are an Electron session's request handlers and enforcement by the OS.
- `observe`: sees and records connections, but a workload can go around it.
- `none`: not covered.

The level is reported with a state: `active`, `unverified` (works, but was not tested in this combination, such as an OS version or a WSL networking mode) or `interrupted` (stopped working while in use).

- Monitor needs `observe`. Standard, Strict and Offline need `enforce`.
- When a path cannot apply the mode, the mode is shown as **unavailable** on that path. It is never shown as Monitor: a protected session is never silently downgraded.
- A protected launch starts only when every path it uses can apply its mode. An unverified path is shown before the launch starts. To run without protection, you change the mode of that scope in Worktabs. Worktabs never changes it for you.
- A path that hands connections to another app, such as the system browser or an [upstream proxy](#upstream-proxies), is reported as a **handoff**. Its level covers the hop to that app. What the other app then connects to is outside Worktabs, even under enforcement by the OS that is scoped to Worktabs' workloads. The handoff says whether Worktabs saw the final destination before the hop (`target-visible`) or not (`target-unknown`). A handoff is shown as a gap but does not stop a launch.
- If enforcement is interrupted, the affected paths become unavailable. New protected launches do not start, and Worktabs shows the interruption. It does not keep the workload running as if it were protected.

When the policy changes, new connections use the new policy at once. Open connections are decided again, and those now denied are closed. A connection opened with a one-time approval stays open until it ends, unless a rule now denies it. Expired approvals affect only new connections.

## Trust boundary

Workloads run as your user, so they can write any file in your profile, including the rules file. Worktabs therefore:

- remembers a digest of the rules file it last wrote or that you confirmed,
- applies a different file, or the removal of a trusted file, only after you confirm it in Worktabs, and keeps the last policy it applied until then,
- applies no part of an invalid file and reports each problem with its place. Until then it keeps the last policy it applied. If there is none, it denies everything except local services.

This catches accidental and simple changes. It does not stop a determined process that runs as the same user: that process can also change the remembered digest or Worktabs itself. To protect against a hostile workload, Strict and Offline need a boundary that the workload cannot cross, such as enforcement by the OS with rights the workload does not have, a different user, or the remote host for SSH. Each platform stage documents its boundary, the privileges it needs, and its gaps.

## Recovery and removal

- To return to the defaults, remove the rules from Worktabs. Removing the file outside Worktabs also works after you confirm the change when Worktabs asks.
- An invalid file does not block your tabs' local services, so the tabs keep working while you fix or remove it.
- The platform stages document how to remove anything they install, and Worktabs leaves existing system firewall rules alone.

## The rules file

The rules are in `outbound-rules.json` in the [data folder](config.md). Without the file, the mode is Monitor.

- Worktabs reads the file at start and checks it again every 2 seconds while it runs.
- Until the settings page for the rules exists ([#372](https://github.com/worktabs/worktabs/issues/372)), you write the file yourself. Worktabs then shows a dialog: **Apply** applies it, **Not now** keeps the rules applied before. A version you decline is not asked about again until the file changes again. A file you wrote but never applied is also asked about at the next start.
- Worktabs keeps the version you applied in `outbound-trusted.json` beside it, so the rules applied last survive a restart. If you never applied a file, nothing but the tabs' local services goes out until you apply or remove it.
- An invalid file is not applied. A dialog lists the problems (the first five, and how many more).
- If you remove the file after applying one, Worktabs asks before it returns to the defaults.

## Electron

Every session of the app is checked before its first request: the side bar and dialog pages, the tabs' workbenches and their webviews, the hidden update probe, the title bar with Dashboard and the visualizers, and the GitHub view. The main process's `net.fetch` uses the default session, so update checks, the downloads of code-server and extensions, Open VSX and Worktabs' own updates are checked too. A session created by anything else is checked as well, with an unknown source.

- **What is checked:** HTTP and HTTPS requests, WebSocket handshakes, and each redirect hop, as a new request for its destination. A denied request is cancelled before Chromium sends anything, so the destination receives nothing. A download is checked as a request, and its URLs are checked again when it starts.
- **Sources:** a request from a tab's workbench or its webviews has that tab's worktree and repository as they are listed in the side bar, also while the tab closes and its page stays a moment to save its state. The app's pages, the update probe and the main process are the app. A request no page owns, such as a service worker's, belongs to the code-server whose origin started it: Chromium gives that origin, and a page's script cannot change it. A webview's site (`<uuid>.localhost:<port>`) belongs to the worktree whose page loaded it first, even after its port goes to another tab, and its storage, service workers included, is deleted with the port's. No code-server takes a released port until that deletion is done, or for the rest of the run if it failed. Since that is known only while Worktabs runs, the service workers the tabs' sessions kept from an earlier run are deleted before the first workbench loads; webviews register theirs again as they load. Otherwise it is unknown, and in the tabs' sessions it goes out only if the app's rules and those of every tab open or closed since Worktabs started would let it, so a tab's script cannot leave its worktree's rules through a service worker, which may outlive its tab.
- **Local services:** while a tab's code-server runs, the tab may reach its port on `127.0.0.1` and `localhost`, and its webviews' sites (`<hash>.localhost`) on that port. The update probe may reach its own code-server, and the title bar the visualizer it opened. Another tab's code-server, a stopped tab's old port and anything an unknown source asks for are not local services.
- **External links:** every link Worktabs opens in the system browser is checked first, as a handoff to another app. A denied link never starts the browser. What the browser connects to after that is outside Worktabs. A link another app opens by its scheme (`mailto:`, `vscode:`, `file:` or a custom one) is checked as well, as a handoff to that app, and recorded with its scheme alone: no address, path or query. No rule can name such a link, so Standard and Monitor open it, and Strict and Offline deny it. A link with a destination the rules can read, such as `wss:`, is decided by that destination.
- **Asking:** there is no place to approve a connection yet. In Strict, a connection that would ask is denied, and its activity says no prompt was available.
- **Existing restrictions stay:** the rules run before the other request handlers of a session, and a request they allow still goes through those. The webview cookie, the visualizer's single origin and the GitHub view's limits keep working as before.

Limits:

- Chromium resolves names itself, so these decisions are `unresolved`: a range rule or an internal address check applies to IP literals only, not to a name that resolves to such an address.
- A request is decided when it starts. An open WebSocket or download keeps going when the rules change.
- The main process also connects without Electron, outside these rules: Node's own HTTP for the helper extension and code-server's readiness checks (all to this machine), and the commands it runs (git, gh, ssh, `wsl.exe`, `claude -p`). The coverage report lists these as `none`.
- Electron's paths are verified on Windows. On macOS and Linux they are reported as `unverified` until they are tested there.

### Activity

Each decision is kept in memory for the activity view ([#372](https://github.com/worktabs/worktabs/issues/372)), the last 1,000 of them. An event has the time, the path, the source (kind, repository, worktree), the protocol, host and port, the action and reason, the rule, the mode and scope, whether it was a handoff, and the kind of request. It never has the URL's path or query, headers, cookies, bodies or command arguments. A tab's requests to its own local services are not recorded when they are allowed: they are most of its requests and say nothing about where data goes.

## How it is built

`src/network/` runs without Electron:

- `addresses.js`: IP literals, CIDR ranges and internal addresses.
- `destinations.js`: host spelling, URLs, host patterns and ports.
- `policy.js`: the rules file (`parsePolicy`, `loadPolicy`), decisions (`evaluate`), one-time approvals (`Approvals`) and the open connections to close after a change (`connectionsToClose`).
- `coverage.js`: the mode in effect on each path (`protection`, `coverageReport`) and whether a launch may start (`launchCheck`).
- `request-hooks.js`: Electron keeps one listener of each request event per session, and a second registration replaces the first. Every handler of a session registers here instead and shares that listener. The outbound check runs first.
- `electron-outbound.js`: the check on each session, the opener for external links, and the coverage of Electron's paths (`electronCoverage`).
- `activity.js`: the bounded history of decisions, and listeners for new ones.
- `rules-store.js`: the rules file, the trusted copy and the confirmation dialog.

Decisions return `allow`, `deny` or `prompt` with a reason code (`rule-allow`, `rule-deny`, `default-allow`, `approval`, `not-allowed`, `internal-address`, `offline`, `unknown-source`, `local-service`, `invalid-request`, `policy-unavailable`, `monitor`, `upstream-proxy`, `proxy-target-unknown`) for the activity view's labels. The history records the outcome of each connection separately (ok, closed, rejected, error).

The rules file looks like this:

```json
{
  "version": 1,
  "mode": "standard",
  "scopes": [{ "repository": "<repository id>", "mode": "strict" }],
  "proxies": [{ "host": "127.0.0.1", "port": 3128 }],
  "rules": [
    { "id": "npm", "action": "allow", "host": "registry.npmjs.org", "protocols": ["https"], "ports": [443], "worktree": "<worktree folder>" },
    { "id": "corp-git", "action": "allow", "host": "git.corp.example", "internal": true },
    { "id": "no-paste", "action": "deny", "host": "*.paste.example", "note": "Keep code off paste sites" }
  ]
}
```

Unknown fields are errors. `id` is unique. A rule has `host` or `cidr`, and at most one of `repository` and `worktree` (neither means the app). Repositories and worktrees are named as Worktabs stores them and are compared exactly.
