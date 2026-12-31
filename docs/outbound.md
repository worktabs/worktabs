# Outbound rules

Outbound rules decide which destinations the app, a repository or a worktree may connect to. This page defines how they behave. The planned work is tracked in [#369](https://github.com/worktabs/worktabs/issues/369).

**Status:** the rules apply to the requests Electron sends and to the links Worktabs opens in the browser (see [Electron](#electron)). The [Security view](#security-view) shows the activity live, reports the [history](#history) kept on this machine, makes rules from its rows and is where you [approve](#approvals) a connection the core holds. No path holds one yet, since none enforces. Workloads (code-server, extensions, agents, terminals) are not covered by the rules yet ([#373](https://github.com/worktabs/worktabs/issues/373) to [#377](https://github.com/worktabs/worktabs/issues/377)). As a preview you can turn on [outbound recording](#the-core) for local tabs: the core decides each connection of their proxy-aware tools with the rules, records the decision and blocks nothing. It also reports the connections of programs that [go around it](#connections-around-the-core).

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

Where [the core](#where-the-core-enforces) enforces, it holds the connection while Worktabs asks, and refuses it if nobody answers in time. Nowhere else can a connection wait for an answer, so the core asks only there.

### Answering

Worktabs asks in its own UI, never in a page a workload can draw:

- A card on the Security view's **Live** tab, above the filters, which never hide it. It shows the destination and protocol, the repository and worktree, where its programs run, which mode asked and where that mode is set, and how long is left.
- A count on the **Security** button in the title bar, and on the Live tab while the Report is shown. It counts cards, that is the answers needed, not connections.
- A system notification for each new card while the Security view is not in front. Clicking it opens the view. It shows the destination and source, never anything from the connection's content.

Connections from one launch of a tab to the same destination (protocol, host and port) share a card. Its answer applies to every one of them that still waits.

- **Deny** refuses them.
- **Allow once** lets them through. The next connection asks again.
- **Allow with a scope…** opens the [rule dialog](#rules-from-a-row). Saving the rule answers the connections that still wait: allow for an allow rule, deny for a deny rule. The core checks the rules again before it lets one go, so a deny rule still wins.

A card ends when it is answered, when its time runs out, when its launch ends, or when the core gives up on it. A connection that ran out, or whose card was dismissed, is refused and grants nothing. An answer that comes too late allows nothing, and the view says so. Nothing is sent again by itself: run the command again. The cards' numbers are known only to Worktabs' own page, and only the main process answers the core.

## Coverage

The mode you ask for is separate from what an environment can apply. Each way out of an environment (Electron's requests, or a terminal in a WSL worktree, for example) reports a level:

- `enforce`: decides every connection of the workload it covers, so a denied connection sends nothing. Examples are an Electron session's request handlers and enforcement by the OS.
- `observe`: sees and records connections, but a workload can go around it.
- `none`: not covered.

The level is reported with a state: `active`, `unverified` (works, but was not tested in this combination, such as an OS version or a WSL networking mode) or `interrupted` (stopped working while in use).

- Monitor needs `observe`. Standard, Strict and Offline need `enforce`.
- When a path cannot apply the mode, the mode is shown as **unavailable** on that path. It is never shown as Monitor: a protected session is never silently downgraded.
- A launch in Strict or Offline starts at once only when every path it uses can apply its mode. Otherwise Worktabs [asks first](#launching-unprotected). Worktabs never lowers the mode for you. A launch in Standard starts, and the [status chips](#status) show where Standard is unavailable.
- A path that hands connections to another app, such as the system browser or an [upstream proxy](#upstream-proxies), is reported as a **handoff**. Its level covers the hop to that app. What the other app then connects to is outside Worktabs, even under enforcement by the OS that is scoped to Worktabs' workloads. The handoff says whether Worktabs saw the final destination before the hop (`target-visible`) or not (`target-unknown`). A handoff is shown as a gap but does not stop a launch.
- If enforcement is interrupted, the affected paths become unavailable. New protected launches ask first, and Worktabs shows the interruption. It does not keep the workload running as if it were protected.

### Launching unprotected

When a tab's worktree is set to Strict or Offline and its programs (code-server, extensions, agents, terminals) run where that mode cannot be applied, Worktabs asks before it starts them, in its own dialog over the window:

- The dialog names the worktree, the mode, the environment and what it can do there (records only, not covered, or stopped working), and that Worktabs' own pages keep the mode.
- **Don't start** is the default, and closing the dialog means the same. The tab stays stopped with the reason, and selecting it asks again.
- **Start without protection** starts it as it is. Worktabs remembers this for that worktree and mode until it quits; a changed mode, or a path that stops working, asks again.
- The mode of a repository is read once its lookup ends, so a repository's Strict is not missed.
- While no version of the rules file is trusted, the mode is not known and the rules file's own dialog asks instead. Tabs in Monitor and Standard start without asking.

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
- A rule you save in the Security view ([Rules from a row](#rules-from-a-row)) is written to the file and applied at once, as Worktabs' own change. Anything else you write in the file yourself. Worktabs then shows a dialog: **Apply** applies it, **Not now** keeps the rules applied before. A version you decline is not asked about again until the file changes again. A file you wrote but never applied is also asked about at the next start.
- Worktabs keeps the version you applied in `outbound-trusted.json` beside it, so the rules applied last survive a restart. If Worktabs cannot save or remove that copy, for example because another program holds it or the disk is full, the change you confirmed is not applied. A second dialog then says so, with **Try again** and **Not now**. If you never applied a file, nothing but the tabs' local services goes out until you apply or remove it.
- An invalid file is not applied. A dialog lists the problems (the first five, and how many more).
- If you remove the file after applying one, Worktabs asks before it returns to the defaults. If `outbound-trusted.json` exists but cannot be read at the start, it asks too.

## Electron

Every session of the app is checked before its first request: the side bar and dialog pages, the tabs' workbenches and their webviews, the hidden update probe, the title bar with Dashboard and the visualizers, and the GitHub view. The main process's `net.fetch` uses the default session, so update checks, the downloads of code-server and extensions, Open VSX and Worktabs' own updates are checked too. A session created by anything else is checked as well, with an unknown source.

- **What is checked:** HTTP and HTTPS requests, WebSocket handshakes, and each redirect hop, as a new request for its destination. A denied request is cancelled before Chromium sends anything, so the destination receives nothing. A download is checked as the requests it makes.
- **Who decides:** in Monitor, Worktabs lets the request go at once and records what the rules would have done. In the other modes it asks [the core](#the-core) and waits for the answer. The core starts for the first such request, whether or not outbound recording is on, and stops when no rule or tab needs it any more. With only Monitor in the rules, as without a rules file, it never starts for this.
- **When the core cannot decide:** in a mode other than Monitor the request or link is denied with the reason `core-unavailable`. For a link, Worktabs also says so in a dialog. Worktabs tries to start the core again after a while, waiting up to 30 seconds between tries.
- **Sources:** a request from a tab's workbench or its webviews has that tab's worktree and repository as they are listed in the side bar, also while the tab closes and its page stays a moment to save its state. The app's pages, the update probe and the main process are the app. A request with no page, such as a service worker's, is unknown: Electron does not say which tab it serves. In the tabs' sessions it goes out only if the app's rules and those of every open or closing tab would let it, so a tab's script cannot leave its worktree's rules through a service worker while the tab is there.
- **Local services:** while a tab's code-server runs, the tab may reach its port on `127.0.0.1` and `localhost`, and its webviews' sites (`<hash>.localhost`) on that port. The update probe may reach its own code-server, and the title bar the visualizer it opened. A request with no page may go back to the running code-server it came from: a webview's service worker is loaded that way. Another tab's code-server and a stopped tab's old port are not local services. These are allowed without asking the core, so a tab's workbench does not depend on it.
- **External links:** every link Worktabs opens in the system browser is checked first, as a handoff to another app. A denied link never starts the browser. What the browser connects to after that is outside Worktabs. A link another app opens by its scheme (`mailto:`, `vscode:`, `file:` or a custom one) is checked as well, as a handoff to that app, and recorded with its scheme alone: no address, path or query. No rule can name such a link, so Standard and Monitor open it, and Strict and Offline deny it. A link with a destination the rules can read, such as `wss:`, is decided by that destination. An HTML page you click in a chat is a `file:` handoff too. When it is denied, or the core cannot decide, the page opens in the editor and no dialog shows.
- **Asking:** Electron cannot hold a request while you answer. In Strict, a request that would ask is denied, and its activity says it could not be held for an answer.
- **WebRTC and WebTransport:** a page in a tab can open both without passing this check. What Worktabs does depends on the tab's mode:

  | | Monitor, Standard | Strict, Offline |
  |---|---|---|
  | WebRTC | Works, not recorded | Blocked, not recorded |
  | WebTransport | Works, not recorded | Removed from extensions' pages; a worker or an empty frame made by a script can still open it, not recorded |

  - In Strict and Offline each page of the tab is loaded with a policy (`Connection-Allowlist`) under which Chromium opens no WebRTC connection, in the page or in a frame its scripts make. An allow rule does not bring it back.
  - Extensions' pages do not find the two APIs there, so a feature that needs them says that it is unavailable. In the extensions Worktabs installs, that is Codex's voice chat. If a page's script gets hold of WebRTC another way and uses it, Chromium ends that page.
  - A page keeps what it was loaded with. After you change a tab's mode, reload the tab.
  - The visualizers in the title bar can open neither, in any mode. Their pages are loaded with a policy that names only their own local server, which also covers workers and the frames a script makes.
- **Existing restrictions stay:** the rules run before the other request handlers of a session, and a request they allow still goes through those. The webview cookie, the visualizer's single origin and the GitHub view's limits keep working as before.

Limits:

- Chromium resolves names itself, so these decisions are `unresolved`: a range rule or an internal address check applies to IP literals only, not to a name that resolves to such an address.
- WebRTC and WebTransport of a page in a tab are never recorded, and only partly blocked (see the table above). The coverage report lists them as a path of their own (`tab-page-peers`) with the level `none`.
- A request is decided when it starts. An open WebSocket or download keeps going when the rules change.
- A service worker can outlive its tab. Once the tab is closed, its worktree's rules no longer apply to the worker's requests; the app's and the open tabs' do.
- A tab in Strict or Offline also limits what the service workers of the other tabs may reach outside this machine.
- The main process also connects without Electron, outside these rules: Node's own HTTP for the helper extension and code-server's readiness checks (all to this machine), and the commands it runs (git, gh, ssh, `wsl.exe`, `claude -p`). The coverage report lists these as `none`.
- Electron's paths are verified on Windows. On macOS and Linux they are reported as `unverified` until they are tested there.

### Activity

Each decision is kept in memory for the [Security view](#security-view), the last 1,000 of them, and written to the [history](#history). An event has the time, the path, the source (kind, repository, worktree), the protocol, host and port, the action and reason, the rule, the mode and scope, whether it was a handoff, and the kind of request. A connection the [core](#the-core) relayed also has its outcome: the result and its reason code, the bytes each way, how long it lasted and whether it carried its token. One that went [around the core](#connections-around-the-core) has the program's name and how long it lasted. Such a connection also has what started the program and its [masked command line](#connections-around-the-core). Beyond that, no event has a URL's path or query, headers, cookies, bodies or command arguments. A tab's requests to its own local services are not recorded when they are allowed: they are most of its requests and say nothing about where data goes.

## Security view

**Security** in the title bar opens the Security view in the tab area, beside the side bar. It follows the VS Code theme of the tab in front. Its **Live** tab shows what the [activity](#activity) holds and the connections [the core](#the-core) relays that are still open. Its **Report** tab shows the [history](#history) of a period. Above both, the [status chips](#status) show the mode, the rules and what each environment can apply, and the Live tab shows the [approvals](#answering) waiting.

- **Recording of tabs** says whether the core records the tabs' connections: on, on with no tab recorded yet, interrupted, or off. When it is off, only Worktabs' own requests appear.
- **New destinations:** the hosts your tabs reached for the first time, at the top of the Live tab whatever the filters ([below](#new-destinations)).
- **Tiles:** active connections with how many wait for an answer, the current upload and download rates, the count of each outcome, and the bytes sent and received.
- **Active connections:** each open connection relayed by the core, with its destination, source, how long it has been open and its bytes so far. One the core holds for an answer is marked PENDING and listed first; its card above the filters is where you answer. One that goes around the core is marked DIRECT.
- **Live feed:** the connections that ended, newest first: time, source, destination and protocol, outcome, bytes each way and duration. A second line says how the rules decided and how the connection ended (with the core's reason code). A connection with nothing to explain has no second line: in Monitor, no rule names it, and it completed, or the program closed it after data went both ways, as `gh` does. One that ended with nothing received always keeps its second line, which says so. A narrow window leaves the environment, and then what sent it, out of one-line rows; hover over the source to see them.
- **Repeated connections:** one-line rows from the same source to the same destination, each within a minute of the next, share a row with their number (`×28`), the bytes of all and the longest duration. Its time opens and closes it. A connection with a second line, and the first one to a host, always has a row of its own.
- **Outcomes:** OK (completed), CLOSED (closed by either side), REJECTED (refused), ERROR (failed) and HANDOFF (handed to the system browser, another app or your own upstream proxy, whose next step is outside Worktabs). Each is written out on its badge as well as colored. Electron does not say how a request ended, so an allowed one is OK.
- **DIRECT:** a program in a tab connected [around the core](#connections-around-the-core). The badge takes the place of the outcome, which is not known; the tiles and the toggles count such a connection as OK. Below it are [what started the program and its command](#connections-around-the-core). Repeated connections of one command to one destination share a row, as other repeated ones do. The duration is approximate, and there is no rule to make, since none would apply.
- **Monitored connections:** a connection that was only recorded (in Monitor, or on a path that cannot block) says so, and says what the rules would have done. A denial that would have applied is highlighted.
- **Sources:** a tab's repository and worktree. Worktabs' own requests are labelled **Shared**, and a request Worktabs cannot attribute is labelled **Unknown source**. The agent is not known yet, and the process only for a connection around the core; the agent's filter, chart and column appear once one is known.
- **Sent by:** what sent the connection. **Tools in tabs** are the programs a tab starts, such as agents, terminals and extensions, through the core or around it. **VS Code page** is a tab's page and its webviews, **Worktabs itself** the app, and **Links** the links opened outside Worktabs. The buttons count the connections of each, open ones included, and show only those.
- **Not measured:** Electron does not report bytes, and those of a DIRECT connection are not known, so their rows say "Not measured" instead of 0 B, and the transfer tiles count them apart. Rates need the core, and say "Not measured" without it.
- **Filters:** what sent it, repository, worktree, agent, environment (Windows, macOS, WSL or SSH, from the worktree's folder) and destination above the tabs, and the outcome toggles and a text search in the feed's heading (in the Report, beside the period). Both tabs share them, and switching tabs keeps them. They apply to the tiles, the charts and the rows alike.
- **Clear** empties the feed in the view (open connections stay), and **LIVE** pauses the feed until you click it again.
- **Results of asking:** a connection refused at an approval says why: not approved, no answer in time, too many waiting, or its tab closed.

### New destinations

A first connection is marked **NEW** in the Live feed and in the Report's details, and its host is listed at the top of the Live tab with the time, the tab, how many connections followed and what they sent. It is there so that you notice when an agent goes somewhere it has no reason to, for example because a web page or a file it read told it to. A new host is not a sign of harm by itself: a new package or website is new too. Nothing is blocked.

- **Which count:** what a tab sends, from its tools and its VS Code page, by host name and for the whole computer. A refused or failed connection counts, and one still open is listed before it ends. The first is the one that started first, also when a later one ends sooner. If it is cut off with no end recorded, its host is listed and no connection is marked. Worktabs' own requests and the links you open do not count, and do not make a host known: an agent's first connection to a host Worktabs also uses is new. A connection from an **Unknown source**, such as an extension that Worktabs starts out of sight to check an update, does count, and the first tab that reaches the same host is marked again. A connection that came without its tab's token does not count: any program on this machine could have sent it. Neither does one to this computer itself: `localhost`, names under `.localhost`, `127.0.0.0/8` and `::1`. An address in your local network counts, and so does another name that resolves to this computer.
- **DIRECT** marks a host that a program reached around the core, with the names of the program and the one that started it; hover over them for the command. Only the address is known, so a service you already know by name is listed again by its address. A UDP socket on Windows has no known destination: it is in the feed, not here.
- **Checked** takes a host off the list, and it is never new again. **Mark all as checked** does so for all that the page has been told of. **Make a rule…** makes a [rule](#rules-from-a-row) from the first connection, once one to that host has ended. It works after the history no longer has that connection.
- **Ask an agent:** going through the list by hand is slow. An agent with [local MCP](local-mcp.md#look-into-new-destinations) can read it, compare each host with what ran in the tab, and mark the ones you agree to as checked.
- **The first time:** after the update that brought this, the hosts already in the history are listed, so you can go through them once.
- **Where it is kept:** in `outbound-hosts.json` in the [data folder](config.md), apart from the history, so a host stays known after its records are gone. **Clear history…** empties it too, and every host is new again. At most 5,000 new hosts are listed, the first ones found, and at most 20,000 checked ones, the latest. While the file cannot be read, every host counts as new until you check it again, and nothing is saved. Once it can be read, what you marked as checked before leaves the list again. The **NEW** marks in the Report stay. If Worktabs quits first, what you checked meanwhile is lost.
- **What it cannot show:** the connections around the core that are [missed](#connections-around-the-core), and data sent to a host you already know. A program that can write to the data folder can edit this file as well as the history.

### Status

The chips above the tabs:

- **Mode:** the app's mode, and how many worktrees and repositories are set to another one. While no version of the rules file is trusted, no mode applies and only local services are allowed.
- **Rules:** how many rules apply, or that there are none and the default (Monitor) applies. A changed or invalid file waiting for your review is shown with what applies meanwhile: the rules applied before, or only local services.
- **Environments:** Worktabs itself (its Electron requests) and each environment of the open tabs, with what it can do: blocks, records only, or not covered, and whether it is unverified or interrupted. In Monitor, one that could block says it records and can also block, and a local environment that no tab is recorded in yet says it records from the next tab started. Where the tabs ask for a mode the environment cannot apply, the chip says which mode is unavailable. It is never shown as Monitor. Where a tab is recorded but the computer's connections cannot be read, the chip says that direct connections are not seen. The tooltip of Worktabs' own chip names what the pages in tabs can send unseen ([WebRTC and WebTransport](#electron)). Where a tab's mode is Strict and the environment can hold its connections for an answer, the chip says Strict asks. Worktabs' own chip never does: Electron cannot hold a request.

The chips follow the rules file and the tabs as they change. The **Recording of tabs** cell stays beside them until the chips take it over ([#374](https://github.com/worktabs/worktabs/issues/374)).

### Rules from a row

A rule can be made from an approval card, from a row of the Live feed or from a row of the Report's details. A refused row always shows **Allow with a scope…**; other rows show **Make a rule…** (in the Report, **Rule…**) on hover or keyboard focus. A link handed to another app by its scheme has no destination a rule can name, so its row has none.

The dialog shows the connection and lets you choose:

- **Action:** allow or deny.
- **Destination:** this host or address. A deny rule can instead cover every name under its parent domain (`*.example.com`, which does not include `example.com` itself). An allow rule names the exact host only: without a list of public suffixes, a parent such as `co.uk` or `github.io` would open other people's names. Switching to allow goes back to the exact host, and Worktabs refuses an allow rule for a parent domain whatever the page sends. An address has no parent domain. A rule you write in the file yourself, such as an allow for `*.npmjs.org`, is not affected.
- **Protocol** and **port:** this one, or all.
- **Scope:** this worktree, this repository, or the whole app, as far as the source has them. Worktabs' own requests and unknown sources offer the whole app only.
- **Internal addresses too:** for an allow rule on a name that led to an internal address, or that Offline refused, since a row does not keep the addresses. Strict and Offline open a name's internal addresses only with it.

Before you save, it shows the rule as it will be written and what it changes: the rule it takes over from, or the rule that still decides instead of it, that it applies only from now on, that it opens public addresses only (or, for a name Chromium resolves itself, that no address check applies, so it also opens the name if it points at an internal address), that Offline (the mode of the connection's own scope) ignores it for public destinations, that the mode there is Monitor, and that the environment only records. The page names only the card or row; the main process reads the connection's destination and source from what it holds, words the preview, and writes the rule to the [rules file](#the-rules-file). **Save** saves only the rule on screen: after you change a choice it stays off until the preview for the new choices arrives, and the main process refuses a rule that differs from the one shown. A rule never replays a request: retry what failed yourself.

While a changed or invalid rules file waits for your review, no rule can be added. A row the history or the feed no longer keeps cannot make one either.

### Report

The **Report** tab reads the history of the last 24 hours, 7, 30 or 90 days, and adds what is recorded while it is open. A long period arrives in parts, newest first; while older ones are still being read, the number of records at the top ends with `…`:

- **Tiles:** the connections in the period, the count and share of each outcome, the destinations (hosts), and the bytes sent and received, with the connections that were not measured counted apart.
- **Connections per day**, **by hour of the day** and **by weekday**, stacked by OK, CLOSED, REJECTED and ERROR, and a **weekday × hour** heatmap, in local time.
- **Outcomes:** a donut of the shares of OK, CLOSED, REJECTED and ERROR. HANDOFF is counted beside it and left out of the shares, since how the other app's connection ended is not known.
- **Sent by**, **agents** and **environments**, with the number of connections of each. The agents appear once the activity carries them.
- **Top destinations:** the busiest hosts with their sources, a bar stacked by outcome, and their transfer, or "Not measured". Where only some were measured, it says how many were not.
- **Details:** every connection behind the totals, 100 to a page, sorted by any column with a button in its heading. Unmeasured bytes read "Not measured" (or "—" for a refusal), never 0 B. The last column makes a [rule](#rules-from-a-row) from the row.

A connection the core holds for an answer is listed in the Live tab as PENDING. It reaches the history when it ends.

## History

Worktabs keeps every decision the [activity](#activity) records, and how its connection ended, in the [data folder](config.md): the newest in `outbound-history.jsonl`, older ones compressed in the `outbound-history` folder. Electron's requests, the core's `core-local` connections and those around it (`core-bypass`) are all in it. It stays on this machine: Worktabs never sends it anywhere.

- **What a record holds:** the time, the path, the source (its kind, repository and worktree folder, and the environment), the protocol, host and port, the outcome, the action and reason, the rule, the mode, what the rules would have done in Monitor, whether it went through your proxy or to another app, the kind of request, and for the core's connections its reason code, the bytes each way and how long it lasted. A connection around the core has the program's name (such as `node.exe`), the names of up to three programs that led to it, its command line [with secrets masked](#connections-around-the-core), and a name the core resolved to the same address.
- **What it never holds:** a URL's path or query, user names or passwords, headers, cookies, request or response bodies, a process's path, or the addresses a name resolved to. The command line of a program that went around the core is the one exception: masking can miss a secret in it. A link opened by another app keeps only its scheme. Each record is built from a fixed list of fields, each checked for its form, and the files are read back the same way, so a damaged or edited file adds no fields. A line that does not fit is dropped, and so is a compressed file that cannot be read.
- **Rotation:** at 10,000 records, `outbound-history.jsonl` is compressed into the folder, to about a thirtieth of its size, and starts again. The name of a compressed file says which records and times it holds.
- **Limits:** at most 1,000,000 records, none older than 90 days. Older records leave the Report at once. A compressed file is removed once its newest record is past the age limit, or when there are too many records, the oldest file first. `outbound-history.jsonl` is rewritten without its old records at the next start, or once it holds one a day past the age limit.
- **Writing:** records are written within a second, and what waits is written when Worktabs quits. If that fails, for example because another program holds the file, Worktabs tries again every 10 seconds and when it quits. After a failure it replaces the whole file, so a line that was cut off does no harm. If only the replacement is refused, it still adds the new records to the file. If the file or the folder cannot be read at the start, nothing is written to them until they can. Until then the Report shows only what was recorded since the start. An open Report shows the older records once it is loaded again. Records that cannot be written at the quit either are lost. While the disk takes nothing, at most 20,000 records are kept: at that number, the oldest 10,000 are dropped.
- **Clearing:** **Clear history…** in the Report asks first, then removes the files and every record, and forgets which [destinations](#new-destinations) are known. A file that cannot be removed is tried again like a failed write. If Worktabs ends first, its records come back at the next start. An archive in the folder that cannot be removed is not: it stays until you clear the history again or it is past the limits. The Live tab keeps what it shows. To clear it by hand, quit Worktabs and delete the file and the folder.

Open connections are counted per run of the core. When the core restarts, the connections it had are gone (they were reset with it), and the new run's connections are new ones, so nothing is counted twice. The core lists its open connections once a second; one it no longer lists, for example because its end was among the events the core dropped, leaves the list within a few seconds. When the core reports nothing for 3 seconds, its connections are hidden, and they come back if it lists them again. The view reads everything again each time it opens.

## The core

The core (`worktabs-core`, in `native/core`) is a small Rust program that Worktabs runs as a proxy for the processes a tab starts. It decides each connection with the rules before it connects, as this page describes. Each scope says whether its path can enforce. Local tabs' scopes cannot, since their workloads can go around the proxy, so the core records what the rules decide and blocks nothing there ([Coverage and limits](#coverage-and-limits)).

Worktabs sends the core the rules it applies: the text of the rules file it trusts (see [Trust boundary](#trust-boundary)), or nothing when it has no policy it may apply, together with this machine's addresses. It sends them again whenever the rules change, and when this machine's addresses change. The core reads the file with the same checks as Worktabs. If it finds a problem Worktabs did not, it applies no policy, and the log says so. The core also decides [Electron's requests and the external links](#electron) in every mode but Monitor.

Worktabs can also run `worktabs-core --analyze` to filter archived history, rebuild the list of new destinations, or read local token usage logs. This separate process opens no listener and runs even with recording off when a file needs analysis. It exits after 15 seconds of inactivity.

### Turning it on

Recording is off by default. Turn it on in **Worktabs settings > Network > Outbound recording (preview)**, or with `outboundRecording` in the [settings file](config.md). It applies to local tabs on Windows and macOS started after you save. Tabs already running keep the environment they started with. Tabs on Linux, WSL tabs and SSH tabs are not covered yet ([#376](https://github.com/worktabs/worktabs/issues/376), [#377](https://github.com/worktabs/worktabs/issues/377)). With recording off, tabs start exactly as before, and Worktabs starts the proxy only when the rules have a mode other than Monitor ([Electron](#electron)).

### What a tab gets

Each launch of a tab gets a scope: a listener on this machine with a port of its own and a random token. The tab's code-server starts with these variables, which its extensions, agents, terminals and their child processes inherit:

- `HTTP_PROXY` and `HTTPS_PROXY`: `http://wt:<token>@<address>:<port>`. The address is `127.0.0.2` on Windows ([why](#codexs-sandbox)) and `127.0.0.1` on macOS.
- `ALL_PROXY`: `socks5h://wt:<token>@<address>:<port>`, for tools that speak SOCKS5 only.
- `NO_PROXY`: `localhost`, `127.0.0.1`, `::1` and your own `NO_PROXY` entries. The tab's code-server, hooks, local MCP and any service on this machine stay direct, as do the hosts you already exempted.
- `NODE_USE_ENV_PROXY=1`, when the code-server's Node supports it. Without it Node's `fetch` and `http.request` ignore the proxy variables. Worktabs reads the Node major version from code-server's `package.json` (`engines.node`) and sets the variable for Node 24 and later. code-server 4.139.1, the default, declares Node 24 (4.151.0 ships Node 24.22.3).

Every spelling of these names the tab would otherwise get (`https_proxy`, `Https_Proxy`) is replaced too, so no tool finds an old value.

The token is how the core knows which worktree a connection belongs to. A connection without the token of the listener it reached is never relayed, since it could come from any process on this machine:

- A request with no token gets one `407` answer with `Proxy-Authenticate: Basic realm="worktabs"`. Tools built on libcurl, such as git, send the proxy URL's credentials only after this challenge. The connection stays open so they can send them on it, and it is recorded once.
- A wrong token, or still no token after the challenge, is refused. SOCKS5 clients must log in with the token (RFC 1929). One that offers no login is refused after its destination is read, so the attempt is still recorded.
- Tokens are compared in constant time, and the listeners accept only loopback connections.
- Any program on this machine, including other users', can reach a loopback port. A scope keeps at most 64 connections that have not shown its token, and the core at most 1,024 connections in all. A connection past either limit is closed at once, so someone who finds a scope's port and keeps 64 connections open can stop the tools of that tab from connecting, but cannot see their traffic, exhaust the core or reach the other scopes. If Worktabs reads the core's events too slowly, the core drops events and counts them in its stats rather than holding them all.

### Codex's sandbox

On Windows, Codex can run commands with networking off. They run as a separate Windows user whose outgoing connections Codex's firewall rules block. The rules leave open the ports of proxy variables that name `127.0.0.1` or `localhost`. A core on such an address would cause two problems:

- A command with networking off could reach the internet through the core.
- The rules cover the whole machine, but each tab has a port of its own that changes at each start. Codex would ask Windows for administrator rights after every start and each time it runs in another tab.

The core therefore listens on `127.0.0.2`, which only this machine can reach too. Codex keeps that address blocked for commands with networking off, so they do not reach the core and are not recorded. Commands Codex runs with networking on use the core and are recorded.

After you update from a preview that used `127.0.0.1`, Codex asks once more, to remove the port it had opened.

### What is recorded

Each connection becomes an [activity](#activity) event on the path `core-local`, with the tab's worktree and repository as its source:

- the protocol (`http` for plain HTTP; for a tunnel, `https` on port 443, `http` on port 80 and `tcp` otherwise, since the core never looks inside it), the host and the port,
- the kind of request (`connect`, `http` or `socks`),
- the decision. On a scope that only records, it is `allow` with reason `monitor`, and `matched` says what your rules in their mode decided. Strict's question counts as a denial there, since nothing asks. A connection refused for its token is recorded as `deny`,
- the outcome: `ok`, `closed`, `rejected` or `error` with a reason code (such as `token_missing`, `policy_denied`, `connect_timeout`, `upstream_auth_unsupported`), the bytes each way, how long it lasted, whether it carried the token and whether it was challenged.

The core never terminates or decrypts TLS. It records no URL path or query, headers, cookies or bodies. For plain HTTP it reads the request line and headers to forward them, removes the hop-by-hop headers and the token, and sends the host and port it decided as the `Host` header in place of the client's, so the request cannot go to another name on the same address. It keeps only host and port.

The core resolves a name once and judges every address it got. It connects only to an address the rules allowed, never to a second lookup's answer, so a changed DNS answer cannot reach an address the rules deny. Where the core enforces, a name the rules deny whatever it resolves to (a `host` deny rule, Offline, or a source Strict cannot ask about) is refused before it is looked up, since the DNS query alone could carry data out. When the addresses could change the outcome, such as a `cidr` rule in the source's scopes, a local service endpoint, or an allowed name in Offline, the name is looked up first. Where the core only records, every name is looked up.

### Where the core enforces

On a scope that enforces, the core acts on the decision:

- A denied connection is refused before anything is sent: an HTTP request or `CONNECT` gets `403 Forbidden`, a SOCKS5 request gets "not allowed by ruleset". The outcome is `rejected` with reason `policy_denied`.
- In Strict, a connection that would ask is held while Worktabs [asks you](#answering), for up to 60 seconds. **Allow once** grants a [one-time approval](#approvals) that this connection uses at once; the rules are checked again then, so a deny rule added meanwhile still wins. **Deny**, no answer in time, or the end of the launch refuses it (`approval_denied`, `approval_expired`, `scope_closed`). Only Worktabs answers: it is the only program that writes to the core's input.
- At most 8 connections of a scope, and 64 in all, wait for an answer at once. Another connection that would ask is refused (`approval_busy`), so a workload that retries in a loop cannot bury you in prompts.
- When the rules change, open connections are decided again, and those now denied are closed (`closed` with reason `policy_changed`). Each is decided for the address it actually reached: the destination's, or through your proxy the proxy's, with the target still unresolved. One opened with an approval stays unless a rule now denies it.

No path enforces yet. Enforcement in WSL, on SSH hosts and by the OS comes in later stages ([#373](https://github.com/worktabs/worktabs/issues/373) to [#377](https://github.com/worktabs/worktabs/issues/377)).

### Connections around the core

A program can ignore the proxy variables or remove them, and one that an agent was talked into running may do just that. The core therefore also looks at the sockets of each local tab's programs, and reports a connection that leaves this computer without going through the core. The Security view marks it **DIRECT**. It is only reported: no rule applies to it, and nothing is stopped.

- **Which programs:** the tab's code-server and everything it starts, by parent process, so two tabs that run the same program are told apart. A program whose parent has ended stays with its tab. If the parent ended before the core saw it, as with `cmd /c start`, Windows still tells the tab by the token in the environment the program started with, for that program and all it starts. The core reads that environment only for a program that has no parent left, started after the tab, and has a connection itself or through a program it started. On macOS the process group tells it.
- **Which connections:** TCP connections, attempts included, and UDP sockets. Left out are those to this computer (loopback, or one of its own addresses at both ends) and those another computer made to a port the program listens on. Addresses in your local network count.
- **What is known:** the program's name, what started it, its command line, the IP address and port, and roughly how long it lasted. The name of the host and the bytes are not known. Windows does not say where a UDP socket sends, so its row has no destination. macOS does when the program connected the socket.
- **What started it:** the names of up to three programs above it, without the tab's code-server, such as `claude.exe › bash.exe › curl.exe`. One that ended before the core looked is missing, with those above it.
- **The command line** shows what the program was asked to do. The core reads it once, when it first sees the connection, and masks it before it leaves the core: values of headers, options, variables and fields whose name says they are secret (`Authorization`, `--token`, `DB_PASSWORD`), logins, query values and fragments in URLs, and text that looks like a token. From the name of a secret on, the rest of that argument is masked, so more than the secret can be hidden. The arguments after it stay readable, except the value of a secret option (`--token …`) and the rest of a header without quotes, so a crafted URL cannot hide what a program was asked to send. The program's folder is left out, and the rest is cut at 400 characters. **Masking cannot catch every secret**, such as a password given as a plain argument (`mysql -phunter2`). The masked command line is kept in the [history](#history), where the Report still shows it after a restart, and agents with [local MCP](local-mcp.md#look-into-new-destinations) can read it for new destinations. With [`outboundRecording`](config.md) off, none is read. A program can also write anything into its own command line, so take it as a hint, not as proof.
- **"Same address as"** names a host that the core itself looked up and that has the same address. Many sites can share one address, for example behind a CDN, so this does not say which one the program meant.
- **What is missed:** the core looks every 250 ms, so a connection that opens and closes between two looks can be missed. So can a program that starts itself through another service (Task Scheduler, WMI, `launchd`), one that ends its parents quickly and hides its origin (a cleared environment on Windows, a new session on macOS), one that connects from a port it also listens on, programs in WSL and containers that a tab uses, and on macOS those of another user (`sudo`). When a tab closes, the programs it leaves behind are no longer followed. After the core restarts, it finds the programs again from code-server down.
- **Cost:** on a Windows computer with about 520 processes, 0.8% to 1.7% of one processor core while a local tab is recorded, the more the busier the computer was. The list of processes takes most of it (5 to 10 ms, against 1.6 ms for the sockets), so it is read every 2 seconds, whenever a socket belongs to a process not seen before, and before a connection is reported. macOS was not measured.
- **Permissions:** none beyond your own. Where the lists cannot be read, the [status chip](#status) says that direct connections are not seen, and the core keeps trying.

Windows job objects would follow the programs without gaps, but Electron already runs code-server in a job that ends with Worktabs. A second job inside it would also hold every program a tab starts, and closing Worktabs would end them all.

### Your own proxy

If the tab would get an `http://` proxy in its variables (an office proxy or another app such as wslproxy), the core chains every connection through it, with the Basic login from its URL if it has one. Plain HTTP goes to that proxy as an ordinary proxied request, and HTTPS as a `CONNECT` tunnel. That proxy resolves the names, so these events are marked `via: upstream-proxy` and `unresolved`, and the coverage shows a handoff. The proxy counts as a [declared upstream proxy](#upstream-proxies) for the tab's connections through the core: the core sees each target before it asks the proxy for it, so the rules decide the target, and where the core enforces a denied target never reaches the proxy.

The core cannot chain through these, and a tab that would use one starts without the core's variables, as it always did. Its coverage reason says which:

- a SOCKS proxy (`upstream-socks`), an `https://` proxy (`upstream-https`) or a PAC file (`upstream-pac`),
- different proxies for HTTP and HTTPS (`upstream-mixed`), or a value that is not a proxy URL (`upstream-invalid`),
- a proxy that asks for NTLM, Negotiate or another login the core cannot give (`upstream-auth`). This is known only after a connection: the core reports `upstream_auth_unsupported`, and tabs started after that in this session start without the core.

### When the core stops

The core exits when Worktabs quits. If it exits while tabs use it, Worktabs:

- holds each scope's port at once, resetting every connection to it, so tools fail fast instead of waiting and no other program can take the port,
- starts the core again after 0.5 seconds, then waits twice as long after each failed start, up to 30 seconds, and keeps trying while tabs use it,
- opens each scope again on the same port with the same token, so running tabs work again without a restart,
- logs the interruption and how long it lasted, and reports the scopes' coverage as `interrupted` until then.

If another program took a scope's port meanwhile, the scope opens on a new port that the running tab cannot know. Its connections fail until you restart the tab, and the log says so. A tab started while the core cannot start starts unrecorded.

### Coverage and limits

On local tabs the core observes; it does not enforce. Its path (`core-local`) reports Monitor as covered and Standard, Strict and Offline as unavailable. A tab in Standard still starts, and the [status chips](#status) show Standard as unavailable there. A tab in Strict or Offline [asks first](#launching-unprotected). No workload is blocked until enforcement comes ([#374](https://github.com/worktabs/worktabs/issues/374), [#375](https://github.com/worktabs/worktabs/issues/375)).

- Only tools that follow the proxy variables are recorded. curl, git over HTTPS, npm, pip, code-server, the Claude and Codex CLIs and Node with `NODE_USE_ENV_PROXY` do. ssh and git over SSH, programs that open sockets themselves, Java without proxy options and tools with their own proxy setting (such as git's `http.proxy`) go around it.
- What goes around the core is [reported](#connections-around-the-core) as far as it is seen, without a decision or its bytes. That includes the hosts in your own `NO_PROXY`, which stay direct, and UDP with QUIC.
- Plain HTTP is one request per connection.

## How it is built

`src/network/` runs without Electron:

- `addresses.js`: IP literals, CIDR ranges and internal addresses.
- `destinations.js`: host spelling, URLs, host patterns and ports.
- `policy.js`: the rules file (`parsePolicy`, `loadPolicy`), the mode and rule that apply to a connection (`modeFor`, `matchRule`), what Monitor records (`monitorDecision`) and the local services (`isLocalService`). It does not decide what may go out: the core does.
- `coverage.js`: the mode in effect on each path (`protection`, `coverageReport`) and whether a launch may start (`launchCheck`).
- `request-hooks.js`: Electron keeps one listener of each request event per session, and a second registration replaces the first. Every handler of a session registers here instead and shares that listener. The outbound check runs first.
- `electron-outbound.js`: the check on each session, the opener for external links, and the coverage of Electron's paths (`electronCoverage`).
- `activity.js`: the bounded history of decisions, and listeners for new ones.
- `connections.js`: the connections the core relays that are still open, by run of the core, with their bytes and rates.
- `security-feed.js`: what the Security view reads: the activity as rows with their outcome and environment, the open connections, what the history adds or clears, the approval cards and the status chips, sent in batches.
- `history.js`: the [history](#history): records built from a fixed list of fields, the files, their rotation, limits and clearing.
- `direct.js`: the form of what is known of a program that went around the core. `fields.js`: the checks it shares with the history.
- `new-hosts.js`: the [new destinations](#new-destinations) and the hosts marked as checked.
- `rules-store.js`: the rules file, the trusted copy and the confirmation dialog, and the rules Worktabs writes itself (`write`).
- `prompts.js`: the approval cards: the core's questions grouped by launch and destination, their expiry, and the answers.
- `rule-draft.js`: the rule a dialog's choices make, its preview against the rules file, and the file with it added.
- `security-actions.js`: what the Security view's buttons do: answering a card, and previewing and saving a rule from a card or a row, read from what the main process holds.
- `security-status.js`: the status chips: the mode, the rules and what each environment can apply.
- `launch-guard.js`: the question before a tab in Strict or Offline starts where its mode cannot be applied.
- `core-process.js`: one run of the core: its process and the line protocol (versioned by `hello`).
- `core-env.js`: the proxy variables of a scope, and reading your own proxy from the variables a tab would get.
- `core-service.js`: starting the core when a tab or a mode that blocks needs it, its decisions for Electron (`decide`), sending it the rules, a scope per launch, restarts on the same ports and tokens, holding ports while it is down, coverage, the core's questions to the user, and the core's events as activity and open connections.
- `native/core`: the core itself (Rust). It speaks one JSON object per line on stdin and stdout and exits when its input closes, so it never outlives Worktabs. `src/policy/` decides, and holds the one-time approvals. `src/bypass/` finds the [connections around the core](#connections-around-the-core), with what it asks of Windows and macOS in a file each. `test/fixtures/outbound-policy.json` holds its cases, and the parts `src/network/` also reads (addresses, hosts, rules files and what Monitor records) are checked against the same file. Its cases for coverage are for `src/network/` alone. Electron's layer connects by itself, so it asks for a decision without a connection (`query`).

Decisions return `allow`, `deny` or `prompt` with a reason code (`rule-allow`, `rule-deny`, `default-allow`, `approval`, `not-allowed`, `internal-address`, `offline`, `unknown-source`, `local-service`, `invalid-request`, `policy-unavailable`, `monitor`, `upstream-proxy`, `proxy-target-unknown`) for the activity view's labels. Worktabs adds `core-unavailable` when the core could not decide, and `bypass` for a connection that went around it. The history records the outcome of each connection separately (ok, closed, rejected, error).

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
