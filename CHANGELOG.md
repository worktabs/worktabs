# Changelog

Built with [git-cliff](https://git-cliff.org) from the prefixes of the commits ([Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/)), not written by hand. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the versions follow [Semantic Versioning](https://semver.org/).

## [0.47.1] - 2027-01-02

### Bug fixes
- show a lock next to private repositories in Sessions ([#873](https://github.com/worktabs/worktabs/pull/873))

## [0.47.0] - 2027-01-02

### Features
- support desktop WSL and SSH tabs, local history and MCP drafts ([#871](https://github.com/worktabs/worktabs/pull/871))

## [0.46.1] - 2027-01-02

### Bug fixes
- return conversations to main when a worktree disappears ([#869](https://github.com/worktabs/worktabs/pull/869))

## [0.46.0] - 2027-01-02

### Features
- offer Antigravity Auto and open Codex Settings over Chat ([#867](https://github.com/worktabs/worktabs/pull/867))

## [0.45.2] - 2027-01-02

### Bug fixes
- keep Antigravity settings in Chat and order the agent tabs ([#865](https://github.com/worktabs/worktabs/pull/865))

## [0.45.1] - 2027-01-01

### Bug fixes
- keep Antigravity in the secondary side bar and reopen saved chats ([#863](https://github.com/worktabs/worktabs/pull/863))

## [0.45.0] - 2027-01-01

### Features
- add Google Antigravity to local tabs, Activity and usage limits ([#861](https://github.com/worktabs/worktabs/pull/861))

## [0.44.0] - 2027-01-01

### Features
- open the Google Antigravity panel in local tabs ([#859](https://github.com/worktabs/worktabs/pull/859))

### Refactoring
- keep what is known of a running Claude subagent in one place ([#858](https://github.com/worktabs/worktabs/pull/858))
- ask discovery what an MCP client sees ([#857](https://github.com/worktabs/worktabs/pull/857))
- build each dialog once, where it is opened ([#856](https://github.com/worktabs/worktabs/pull/856))

### Tests
- build the pages under test from their own index.html ([#855](https://github.com/worktabs/worktabs/pull/855))

## [0.43.2] - 2027-01-01

### Bug fixes
- keep sending the agents' events after an answer that breaks off ([#846](https://github.com/worktabs/worktabs/pull/846))
- confirm an opened Codex conversation while Codex Diff is in view ([#836](https://github.com/worktabs/worktabs/pull/836))

### Refactoring
- read the shown conversation in tests as the page does ([#845](https://github.com/worktabs/worktabs/pull/845))
- share the child process code of the two Windows wrappers ([#840](https://github.com/worktabs/worktabs/pull/840))
- send the agent wrappers' requests with one function per file ([#839](https://github.com/worktabs/worktabs/pull/839))
- pass a one-time approval to the decision instead of storing it ([#838](https://github.com/worktabs/worktabs/pull/838))
- use the shared helpers for waits and for counting a download ([#837](https://github.com/worktabs/worktabs/pull/837))
- return the props of a chat's React tree without a reason ([#834](https://github.com/worktabs/worktabs/pull/834))
- check once that the clone dialog is in front ([#833](https://github.com/worktabs/worktabs/pull/833))
- build the elements of the dialog page in one way ([#832](https://github.com/worktabs/worktabs/pull/832))
- list the dialog's forms and their empty state once ([#831](https://github.com/worktabs/worktabs/pull/831))
- read and write stored view choices in one place ([#830](https://github.com/worktabs/worktabs/pull/830))
- decide once whether Usage, Time and PRs can be shown ([#829](https://github.com/worktabs/worktabs/pull/829))
- remove values that the Dashboard and Harness models compute for nobody ([#828](https://github.com/worktabs/worktabs/pull/828))
- remove the side bar functions that only pass a call on ([#827](https://github.com/worktabs/worktabs/pull/827))
- remove the combined session tracker that only tests used ([#826](https://github.com/worktabs/worktabs/pull/826))
- import names from the files that define them ([#825](https://github.com/worktabs/worktabs/pull/825))
- remove the unpinned extension rule of WSL tabs ([#824](https://github.com/worktabs/worktabs/pull/824))
- remove the coverage query that the app never sends to the core ([#823](https://github.com/worktabs/worktabs/pull/823))
- build Monitor decisions with the existing recorded() ([#822](https://github.com/worktabs/worktabs/pull/822))

### Documentation
- stop a readiness report that lacks a required step ([#842](https://github.com/worktabs/worktabs/pull/842))
- ask for replaced code to go in the same change ([#841](https://github.com/worktabs/worktabs/pull/841))

## [0.43.1] - 2026-12-31

### Bug fixes
- keep an excluded worktree's destinations hidden after its tab closes ([#802](https://github.com/worktabs/worktabs/pull/802))
- keep what was entered in the form for a new MCP client ([#801](https://github.com/worktabs/worktabs/pull/801))
- say when confirmed outbound rules could not be applied ([#800](https://github.com/worktabs/worktabs/pull/800))

## [0.43.0] - 2026-12-31

### Features
- show a conversation beside the code of the worktree it works in ([#785](https://github.com/worktabs/worktabs/pull/785))
- fold subagents with no activity in the chosen Dashboard period ([#783](https://github.com/worktabs/worktabs/pull/783))

### Bug fixes
- match local MCP exclusions by folder, not by spelling ([#796](https://github.com/worktabs/worktabs/pull/796))
- read the changed files without locking the index ([#794](https://github.com/worktabs/worktabs/pull/794))
- count the agent logs that can be read when another cannot ([#793](https://github.com/worktabs/worktabs/pull/793))
- keep settings in step when a file is held ([#791](https://github.com/worktabs/worktabs/pull/791))
- keep network history and checked destinations through failed reads and writes ([#790](https://github.com/worktabs/worktabs/pull/790))
- keep saved records when their file cannot be read ([#789](https://github.com/worktabs/worktabs/pull/789))
- keep the tabs when tabs.json cannot be read at the start ([#788](https://github.com/worktabs/worktabs/pull/788))
- let the assignment ledger recover from a refused save or read ([#786](https://github.com/worktabs/worktabs/pull/786))
- try again when Windows refuses to replace a saved file for a moment ([#784](https://github.com/worktabs/worktabs/pull/784))
- keep U+2028 and U+2029 from breaking messages with WSL and SSH hosts ([#782](https://github.com/worktabs/worktabs/pull/782))
- keep a tab that does not answer from holding up closing and suspension ([#781](https://github.com/worktabs/worktabs/pull/781))
- ask about unsaved work even when the window layout cannot be saved ([#779](https://github.com/worktabs/worktabs/pull/779))
- do not treat a failed check before a worktree removal as nothing to lose ([#778](https://github.com/worktabs/worktabs/pull/778))
- check the first message of start_conversation like send_message ([#761](https://github.com/worktabs/worktabs/pull/761))

### Documentation
- base readiness reports on recorded evidence ([#795](https://github.com/worktabs/worktabs/pull/795))
- look for failed checks and missing recovery when searching for candidates ([#777](https://github.com/worktabs/worktabs/pull/777))
- put the lessons of refactoring round 5 into the playbooks ([#762](https://github.com/worktabs/worktabs/pull/762))

### Tests
- wait for half-written settings in the sync test ([#792](https://github.com/worktabs/worktabs/pull/792))
- end the WSL agent at once so the macOS tests finish ([#787](https://github.com/worktabs/worktabs/pull/787))

## [0.42.0] - 2026-12-30

### Features
- show the pull requests of a conversation ([#752](https://github.com/worktabs/worktabs/pull/752))
- show a conversation under the worktree it works in ([#742](https://github.com/worktabs/worktabs/pull/742))

### Bug fixes
- bring back the Chat window width even when another tab does not answer ([#756](https://github.com/worktabs/worktabs/pull/756))
- close the SSH tabs whose editor stopped when a group close fails ([#753](https://github.com/worktabs/worktabs/pull/753))
- restore chat, theme and input controls in hosted SSH tabs ([#751](https://github.com/worktabs/worktabs/pull/751))
- keep the last 30 local calendar days of Harness history ([#750](https://github.com/worktabs/worktabs/pull/750))

### Performance
- group merged PRs by repository once ([#757](https://github.com/worktabs/worktabs/pull/757))

### Refactoring
- format local dates in one place for the app and its page ([#759](https://github.com/worktabs/worktabs/pull/759))
- share the check that a tab still has the same run ([#754](https://github.com/worktabs/worktabs/pull/754))

### Documentation
- require every refactoring comparison to prove that it can fail ([#741](https://github.com/worktabs/worktabs/pull/741))
- let agents find refactoring candidates and choose how to verify each change ([#740](https://github.com/worktabs/worktabs/pull/740))

### Tests
- catch UTC dates in the callers of the local date helpers ([#758](https://github.com/worktabs/worktabs/pull/758))

## [0.41.0] - 2026-12-29

### Features
- install headless Chromium for hosted SSH editors ([#714](https://github.com/worktabs/worktabs/pull/714))
- keep SSH chat tabs open in headless Chromium on Linux ([#708](https://github.com/worktabs/worktabs/pull/708))
- keep Codex chat running across SSH extension host restarts ([#703](https://github.com/worktabs/worktabs/pull/703))
- restore SSH terminals across editor restarts ([#695](https://github.com/worktabs/worktabs/pull/695))
- keep opted-in SSH editors running after disconnect ([#693](https://github.com/worktabs/worktabs/pull/693))
- name the read access levels by what each one adds ([#692](https://github.com/worktabs/worktabs/pull/692))

### Bug fixes
- count usage of branches and models named like object properties ([#711](https://github.com/worktabs/worktabs/pull/711))
- open HTML pages linked in a chat in the browser ([#694](https://github.com/worktabs/worktabs/pull/694))
- prevent overlapping SSH editors after connection loss ([#690](https://github.com/worktabs/worktabs/pull/690))
- show the whole update result in Settings ([#691](https://github.com/worktabs/worktabs/pull/691))

### Performance
- group Dashboard rows once per chart ([#724](https://github.com/worktabs/worktabs/pull/724))
- add new records to the loaded Report history without copying it ([#712](https://github.com/worktabs/worktabs/pull/712))
- avoid copying Report history on every Live redraw ([#701](https://github.com/worktabs/worktabs/pull/701))

### Refactoring
- name the Dashboard's Usage and Time row fields ([#726](https://github.com/worktabs/worktabs/pull/726))
- share local days and month starts in the main process ([#725](https://github.com/worktabs/worktabs/pull/725))
- name the checks for a tab or run that changed meanwhile ([#723](https://github.com/worktabs/worktabs/pull/723))
- update clone state in one place ([#721](https://github.com/worktabs/worktabs/pull/721))
- name the fields of Dashboard PR usage rows ([#707](https://github.com/worktabs/worktabs/pull/707))
- keep Dashboard ranking headers and cells together ([#706](https://github.com/worktabs/worktabs/pull/706))
- separate PR matching from usage aggregation in pullRows ([#705](https://github.com/worktabs/worktabs/pull/705))
- separate pruning missing extensions from listing failed installs ([#702](https://github.com/worktabs/worktabs/pull/702))

### Documentation
- add a playbook for refactoring rounds ([#727](https://github.com/worktabs/worktabs/pull/727))
- clean up helper worktrees after their PR merges ([#722](https://github.com/worktabs/worktabs/pull/722))

## [0.40.0] - 2026-12-29

### Features
- message a Claude conversation that is not in view by its title ([#682](https://github.com/worktabs/worktabs/pull/682))
- show what started a direct connection and its command ([#670](https://github.com/worktabs/worktabs/pull/670))
- run Worktabs on Linux ([#658](https://github.com/worktabs/worktabs/pull/658))
- choose how much conversation detail each MCP client can read ([#673](https://github.com/worktabs/worktabs/pull/673))
- show uncommitted files and unpushed commits in Projects ([#675](https://github.com/worktabs/worktabs/pull/675))
- start Claude Code and Codex child conversations in WSL tabs ([#671](https://github.com/worktabs/worktabs/pull/671))
- detect connections that bypass the core ([#644](https://github.com/worktabs/worktabs/pull/644))
- ask before reading agent logs for Dashboard usage ([#647](https://github.com/worktabs/worktabs/pull/647))
- let users choose approvals when enabling an agent ([#643](https://github.com/worktabs/worktabs/pull/643))
- show what the agent receives for branch name suggestions ([#633](https://github.com/worktabs/worktabs/pull/633))
- explain unavailable conversation destinations in local MCP ([#632](https://github.com/worktabs/worktabs/pull/632))
- block WebRTC of tab pages in Strict and Offline ([#634](https://github.com/worktabs/worktabs/pull/634))
- let an agent look into new destinations and mark them as checked ([#622](https://github.com/worktabs/worktabs/pull/622))
- add a Review view with the chat, the changes and their diffs ([#602](https://github.com/worktabs/worktabs/pull/602))
- share the chat and side bar widths across all tabs ([#598](https://github.com/worktabs/worktabs/pull/598))
- mark first connections as NEW and group repeated ones ([#605](https://github.com/worktabs/worktabs/pull/605))
- rotate the outbound history and keep 90 days of it ([#603](https://github.com/worktabs/worktabs/pull/603))
- open a full-width Home dashboard from the title bar ([#570](https://github.com/worktabs/worktabs/pull/570))
- offer project accounts as an opt-in beta on Windows and WSL ([#568](https://github.com/worktabs/worktabs/pull/568))
- keep chat to the left of Explorer and the editor in Code ([#565](https://github.com/worktabs/worktabs/pull/565))
- choose Claude Code and Codex accounts per project in development builds ([#567](https://github.com/worktabs/worktabs/pull/567))
- show active projects first in New chat ([#566](https://github.com/worktabs/worktabs/pull/566))
- open files with the default desktop app ([#564](https://github.com/worktabs/worktabs/pull/564))
- restore the Code layout when a chat link opens a file ([#560](https://github.com/worktabs/worktabs/pull/560))
- approve held connections and make rules in the Security view ([#522](https://github.com/worktabs/worktabs/pull/522))
- report outbound activity from a local history in the Security view ([#513](https://github.com/worktabs/worktabs/pull/513))
- show outbound connections live in a Security view ([#508](https://github.com/worktabs/worktabs/pull/508))
- move the outbound policy into the Rust core ([#482](https://github.com/worktabs/worktabs/pull/482))
- add the Rust core with a recording proxy for local tabs ([#469](https://github.com/worktabs/worktabs/pull/469))

### Bug fixes
- mask the value of a secret option when it starts with a hyphen ([#679](https://github.com/worktabs/worktabs/pull/679))
- hold the visualizers' pages to their own local server ([#680](https://github.com/worktabs/worktabs/pull/680))
- read further pages of Open VSX before taking a universal build ([#678](https://github.com/worktabs/worktabs/pull/678))
- open Claude Code suggested sessions in the chat panel ([#672](https://github.com/worktabs/worktabs/pull/672))
- keep Security's numbers inside their tiles beside the side bar ([#669](https://github.com/worktabs/worktabs/pull/669))
- do not let a tab in Restricted Mode hold up updates ([#663](https://github.com/worktabs/worktabs/pull/663))
- clear a background command from the side bar when its Monitor expires ([#662](https://github.com/worktabs/worktabs/pull/662))
- leave addresses inside this computer out of the new destinations ([#629](https://github.com/worktabs/worktabs/pull/629))
- show missed changes in the number on Review ([#613](https://github.com/worktabs/worktabs/pull/613))
- leave connections without a tab's token out of NEW ([#615](https://github.com/worktabs/worktabs/pull/615))
- keep the update probe from using up NEW ([#612](https://github.com/worktabs/worktabs/pull/612))
- name the tab's agent on a suspended tab ([#594](https://github.com/worktabs/worktabs/pull/594))
- restore Code width when a Claude Code tool row opens a file ([#578](https://github.com/worktabs/worktabs/pull/578))
- make the Security view easier to read ([#576](https://github.com/worktabs/worktabs/pull/576))
- restore Code width when a chat link opens an image preview ([#573](https://github.com/worktabs/worktabs/pull/573))
- keep Codex's network-off commands away from the core ([#574](https://github.com/worktabs/worktabs/pull/574))
- keep new Codex chats in Today until the first prompt arrives ([#562](https://github.com/worktabs/worktabs/pull/562))

### Performance
- shorten local token usage scans and skip small worker launches ([#657](https://github.com/worktabs/worktabs/pull/657))
- join a long Report history once instead of after every part ([#652](https://github.com/worktabs/worktabs/pull/652))
- offload outbound history and local usage log parsing to the Rust core ([#648](https://github.com/worktabs/worktabs/pull/648))

### Refactoring
- move the Report's charts out of the Security view script ([#654](https://github.com/worktabs/worktabs/pull/654))
- share the round axis steps of Usage and Security ([#655](https://github.com/worktabs/worktabs/pull/655))
- share the listeners of the five sources of the Security feed ([#653](https://github.com/worktabs/worktabs/pull/653))
- share text element creation across dialogs and the sidebar ([#650](https://github.com/worktabs/worktabs/pull/650))
- share Dashboard period and scope rules across Usage, Time and PRs ([#649](https://github.com/worktabs/worktabs/pull/649))
- isolate extension install failure tracking ([#631](https://github.com/worktabs/worktabs/pull/631))
- share Codex turn cleanup across matching transitions ([#630](https://github.com/worktabs/worktabs/pull/630))
- share text button creation across sidebar cards ([#628](https://github.com/worktabs/worktabs/pull/628))
- require the development control actions ([#626](https://github.com/worktabs/worktabs/pull/626))
- use the shared page theme in dialogs ([#627](https://github.com/worktabs/worktabs/pull/627))
- reuse Dashboard calendar helpers in the Time view ([#625](https://github.com/worktabs/worktabs/pull/625))
- ask each agent's module where its logs are and what they count ([#591](https://github.com/worktabs/worktabs/pull/591))
- ask each agent's module about its part in local MCP ([#590](https://github.com/worktabs/worktabs/pull/590))
- ask each agent's module about its CLI, accounts and usage ([#589](https://github.com/worktabs/worktabs/pull/589))
- ask each agent's module how its chat panel works ([#588](https://github.com/worktabs/worktabs/pull/588))
- move each agent's conversation rules into its own module ([#587](https://github.com/worktabs/worktabs/pull/587))
- stop falling back to Claude for an unknown agent ([#586](https://github.com/worktabs/worktabs/pull/586))
- have the core decide Electron's requests and links ([#554](https://github.com/worktabs/worktabs/pull/554))

### Documentation
- cut preview releases from main ([#681](https://github.com/worktabs/worktabs/pull/681))
- explain what looking for direct connections reads ([#651](https://github.com/worktabs/worktabs/pull/651))
- explain what Worktabs reads, stores and sends before installation ([#645](https://github.com/worktabs/worktabs/pull/645))

### Tests
- run shared modules with a sample third agent ([#592](https://github.com/worktabs/worktabs/pull/592))

### CI
- accept a base from before pstack was adopted

## [0.30.0] - 2026-12-24

### Features
- remember separate window widths for Chat and Code ([#551](https://github.com/worktabs/worktabs/pull/551))
- show only relevant WSL architectures in extension settings ([#547](https://github.com/worktabs/worktabs/pull/547))
- compare Windows and WSL extensions and retry failed updates by target ([#543](https://github.com/worktabs/worktabs/pull/543))
- make Chat or Code one choice for all tabs ([#549](https://github.com/worktabs/worktabs/pull/549))
- switch a tab between an immersive chat and the workbench ([#545](https://github.com/worktabs/worktabs/pull/545))
- show recently used projects first in the New chat picker ([#539](https://github.com/worktabs/worktabs/pull/539))

### Bug fixes
- keep a tab's port when it resumes right after suspension ([#540](https://github.com/worktabs/worktabs/pull/540))

### Documentation
- explain how WSL tabs resume after suspension ([#544](https://github.com/worktabs/worktabs/pull/544))

## [0.29.0] - 2026-12-23

### Features
- rename Explorer to Projects and start new chats from Sessions ([#532](https://github.com/worktabs/worktabs/pull/532))

### Bug fixes
- show subagent counts on parent conversations in Explorer ([#529](https://github.com/worktabs/worktabs/pull/529))

### CI
- verify plugin sources and report pstack updates for review ([#528](https://github.com/worktabs/worktabs/pull/528))

### Chores
- adopt pstack for Claude Code and Codex and keep both PR reviews ([#526](https://github.com/worktabs/worktabs/pull/526))

## [0.28.0] - 2026-12-21

### Features
- choose Claude Code or Codex on first launch ([#519](https://github.com/worktabs/worktabs/pull/519))
- edit language, permission mode, idle suspend, update check and extra extensions in Settings ([#510](https://github.com/worktabs/worktabs/pull/510))
- undo and edit repository and GitHub settings on Settings > Locations ([#506](https://github.com/worktabs/worktabs/pull/506))
- let users dismiss one Activity row of a Claude subagent not confirmed to end ([#507](https://github.com/worktabs/worktabs/pull/507))
- show Claude Code subagents as rows in Dashboard Activity ([#503](https://github.com/worktabs/worktabs/pull/503))
- draft Worktabs feedback from a conversation ([#500](https://github.com/worktabs/worktabs/pull/500))
- add a read-only Worktabs help skill ([#499](https://github.com/worktabs/worktabs/pull/499))

### Bug fixes
- name Codex subagents in Activity as the sidebar does ([#497](https://github.com/worktabs/worktabs/pull/497))

### Refactoring
- record agent activity locally even when `harnessRecord: false` was set. The record contains counts, names and times only. Branch suggestions now use the default agent ([#521](https://github.com/worktabs/worktabs/pull/521))
- retire the custom code-server and extension paths, sidebar width, gallery restriction and paste fallback settings ([#518](https://github.com/worktabs/worktabs/pull/518))
- drop token-usage formats no release wrote ([#502](https://github.com/worktabs/worktabs/pull/502))
- remove the Zoetrope cleanup and mark compatibility code with its exit condition ([#501](https://github.com/worktabs/worktabs/pull/501))
- remove the cloneRoot setting and point held extensions to Settings ([#496](https://github.com/worktabs/worktabs/pull/496))

### Documentation
- sync the Japanese documents with the English ones ([#523](https://github.com/worktabs/worktabs/pull/523))
- explain signing limits and how to verify Worktabs downloads ([#509](https://github.com/worktabs/worktabs/pull/509))
- post each Codex review trigger as its own comment ([#505](https://github.com/worktabs/worktabs/pull/505))
- show how to ask a coding assistant about Worktabs ([#498](https://github.com/worktabs/worktabs/pull/498))
- keep PR intent through reviews and add a delegation skill ([#494](https://github.com/worktabs/worktabs/pull/494))

### Tests
- restore the Codex conversation navigation check ([#511](https://github.com/worktabs/worktabs/pull/511))

## [0.27.0] - 2026-12-20

### Features
- offer preview releases and let users return to stable ([#478](https://github.com/worktabs/worktabs/pull/478))
- show rework per merged pull request on the Dashboard ([#456](https://github.com/worktabs/worktabs/pull/456))
- deliver messages and reports to Codex in WSL tabs ([#453](https://github.com/worktabs/worktabs/pull/453))
- show provider marks for models and give repositories their own chart colors ([#452](https://github.com/worktabs/worktabs/pull/452))
- show tokens per merged pull request on the Dashboard ([#448](https://github.com/worktabs/worktabs/pull/448))
- deliver messages and reports to Claude Code in WSL tabs ([#447](https://github.com/worktabs/worktabs/pull/447))
- hide repository actions in Sessions and clear state filters at once ([#446](https://github.com/worktabs/worktabs/pull/446))
- list stalled conversations and worktrees on the Dashboard ([#444](https://github.com/worktabs/worktabs/pull/444))
- float the sidebar's notice cards above the usage footer ([#442](https://github.com/worktabs/worktabs/pull/442))
- show time spent waiting for the user on the Dashboard ([#443](https://github.com/worktabs/worktabs/pull/443))
- choose the Activity timeline period on the Dashboard ([#440](https://github.com/worktabs/worktabs/pull/440))
- call the helper extension in WSL tabs through the WSL agent ([#436](https://github.com/worktabs/worktabs/pull/436))

### Bug fixes
- stop the spinner for stalled Claude subagents and settle their missing ends ([#462](https://github.com/worktabs/worktabs/pull/462))
- match moved Codex rollouts to their old read offsets in the migration ([#460](https://github.com/worktabs/worktabs/pull/460))
- decide migration freshness from the old file's read offsets ([#458](https://github.com/worktabs/worktabs/pull/458))
- attribute tokens to the worktree a conversation works in ([#451](https://github.com/worktabs/worktabs/pull/451))

### Performance
- read WSL transcripts and harness files through the WSL agent ([#438](https://github.com/worktabs/worktabs/pull/438))

### Documentation
- explain how to remove Worktabs' files from a WSL distribution ([#437](https://github.com/worktabs/worktabs/pull/437))

### Tests
- wait for the VSIX stream in the failing WSL VSIX test ([#435](https://github.com/worktabs/worktabs/pull/435))

## [0.26.0] - 2026-12-20

### Features
- connect Claude Code and Codex in WSL tabs to local MCP ([#429](https://github.com/worktabs/worktabs/pull/429))
- record token usage per repository and show it in a Dashboard tab ([#428](https://github.com/worktabs/worktabs/pull/428))
- show Claude background commands that outlive a turn ([#426](https://github.com/worktabs/worktabs/pull/426))
- let Codex delegate tasks from local MCP Settings ([#427](https://github.com/worktabs/worktabs/pull/427))
- edit release waiting days and install a waiting release early from Settings ([#418](https://github.com/worktabs/worktabs/pull/418))
- let Claude Code delegate tasks from local MCP Settings ([#419](https://github.com/worktabs/worktabs/pull/419))
- connect Claude Code and Codex to local MCP from Settings ([#416](https://github.com/worktabs/worktabs/pull/416))
- add an Appearance section with twelve named themes ([#417](https://github.com/worktabs/worktabs/pull/417))

### Bug fixes
- name a Codex child thread after its assignment ([#411](https://github.com/worktabs/worktabs/pull/411))
- deliver reports to a Codex parent reopened after a restart ([#410](https://github.com/worktabs/worktabs/pull/410))

## [0.25.0] - 2026-12-19

### Features
- start Codex child assignments without a draft ([#407](https://github.com/worktabs/worktabs/pull/407))
- report failed extension installs per extension and retry them from Settings ([#405](https://github.com/worktabs/worktabs/pull/405))
- start Claude assignments without a draft to submit ([#403](https://github.com/worktabs/worktabs/pull/403))
- choose where repositories are listed from in Settings ([#404](https://github.com/worktabs/worktabs/pull/404))
- clone any repository by its URL from the plus menu ([#401](https://github.com/worktabs/worktabs/pull/401))
- show extensions held back by the minimum release age ([#402](https://github.com/worktabs/worktabs/pull/402))
- deliver agent messages to Claude Code through its inbox ([#398](https://github.com/worktabs/worktabs/pull/398))
- scan only the WSL distros chosen, asking about new ones in the sidebar ([#399](https://github.com/worktabs/worktabs/pull/399))
- manage local MCP access and test connections in Settings ([#395](https://github.com/worktabs/worktabs/pull/395))
- delay code-server and extension updates with a minimum release age ([#390](https://github.com/worktabs/worktabs/pull/390))
- clone into ghq's layout without ghq, asking for the root once ([#394](https://github.com/worktabs/worktabs/pull/394))

### Bug fixes
- pin only the top-level extension for the minimum release age ([#397](https://github.com/worktabs/worktabs/pull/397))
- give immediate feedback when users activate Worktabs buttons ([#393](https://github.com/worktabs/worktabs/pull/393))
- offer every WSL distribution as a clone destination ([#389](https://github.com/worktabs/worktabs/pull/389))
- log which processes block a Worktabs update on Windows ([#386](https://github.com/worktabs/worktabs/pull/386))
- skip unsupported Codex Audio installs and updates ([#384](https://github.com/worktabs/worktabs/pull/384))
- allow Open VSX installs for unmanaged extensions ([#361](https://github.com/worktabs/worktabs/pull/361))

### Documentation
- sync the Japanese documents with the English ones ([#406](https://github.com/worktabs/worktabs/pull/406))
- fast-forward the main worktree after a merge ([#391](https://github.com/worktabs/worktabs/pull/391))
- explain how to connect to local WSL with or without an SSH server ([#387](https://github.com/worktabs/worktabs/pull/387))
- delete merged task branches after cleanup ([#385](https://github.com/worktabs/worktabs/pull/385))

## [0.24.0] - 2026-12-17

### Features
- archive conversations from the Sessions sidebar ([#357](https://github.com/worktabs/worktabs/pull/357))
- group Sessions and Activity by last prompt date ([#354](https://github.com/worktabs/worktabs/pull/354))
- remove private mode from Team and show conversation history by default ([#351](https://github.com/worktabs/worktabs/pull/351))
- return one explicit assignment report to the original parent ([#349](https://github.com/worktabs/worktabs/pull/349))
- start scoped worktrees and conversations for MCP assignments ([#348](https://github.com/worktabs/worktabs/pull/348))
- deliver reviewed agent messages to exact live conversations ([#347](https://github.com/worktabs/worktabs/pull/347))
- scope local MCP discovery to authorized workspaces and conversations ([#346](https://github.com/worktabs/worktabs/pull/346))

### Bug fixes
- keep Explorer conversations and elapsed time on one line ([#358](https://github.com/worktabs/worktabs/pull/358))
- keep WSL tabs under their last known repository on restore ([#353](https://github.com/worktabs/worktabs/pull/353))

### Tests
- verify scoped handoffs and a bounded review across workspaces ([#350](https://github.com/worktabs/worktabs/pull/350))

## [0.23.0] - 2026-12-17

### Features
- manage Worktabs and extension updates without leaving Settings ([#344](https://github.com/worktabs/worktabs/pull/344))
- restore hidden editor toolbars and hide only Claude Code and Codex launch buttons by default ([#343](https://github.com/worktabs/worktabs/pull/343))
- keep recent sessions in last prompt order across repositories ([#342](https://github.com/worktabs/worktabs/pull/342))
- distinguish tab startup, active work and pending decisions ([#341](https://github.com/worktabs/worktabs/pull/341))
- show startup and conversation progress in the work area ([#340](https://github.com/worktabs/worktabs/pull/340))

### Performance
- install verified snapshots during updates in idle WSL distributions ([#339](https://github.com/worktabs/worktabs/pull/339))

## [0.22.0] - 2026-12-17

### Features
- trace instruction loads through a selectable map ([#329](https://github.com/worktabs/worktabs/pull/329))
- organize Harness by scope, findings and evidence ([#328](https://github.com/worktabs/worktabs/pull/328))
- keep usage windows readable in narrow sidebars ([#320](https://github.com/worktabs/worktabs/pull/320))
- choose and restore a color theme across tabs ([#319](https://github.com/worktabs/worktabs/pull/319))
- bundle six Worktabs color themes in the helper ([#318](https://github.com/worktabs/worktabs/pull/318))
- show Windows and connected WSL agents together in Team ([#317](https://github.com/worktabs/worktabs/pull/317))
- open Linux and WSL worktrees over SSH ([#313](https://github.com/worktabs/worktabs/pull/313))
- compare work and input waits on the Activity timeline ([#316](https://github.com/worktabs/worktabs/pull/316))
- retain observed session intervals for Activity ([#315](https://github.com/worktabs/worktabs/pull/315))
- share conversation activity and decisions across all three views ([#314](https://github.com/worktabs/worktabs/pull/314))
- group open conversations in the sidebar Sessions view ([#312](https://github.com/worktabs/worktabs/pull/312))
- Align navigation and clarify sidebar hierarchy ([#311](https://github.com/worktabs/worktabs/pull/311))
- Recover progress from active conversation transcripts ([#310](https://github.com/worktabs/worktabs/pull/310))
- Describe live conversation activity without saving prompts ([#309](https://github.com/worktabs/worktabs/pull/309))
- separate conversation activity, decisions and turn outcomes ([#302](https://github.com/worktabs/worktabs/pull/302))

### Bug fixes
- remove the white background from the Codex icon ([#331](https://github.com/worktabs/worktabs/pull/331))
- remember optional Codex guidance across worktrees ([#330](https://github.com/worktabs/worktabs/pull/330))
- localize Harness labels and simplify recording notices ([#327](https://github.com/worktabs/worktabs/pull/327))
- reconcile recorded hook time with timed runs ([#326](https://github.com/worktabs/worktabs/pull/326))
- report hook blocks and errors without flagging silence ([#325](https://github.com/worktabs/worktabs/pull/325))
- compare Harness activity by provider ([#324](https://github.com/worktabs/worktabs/pull/324))
- separate cached input from other Codex tokens ([#323](https://github.com/worktabs/worktabs/pull/323))
- separate confirmed skill reads from explicit calls ([#322](https://github.com/worktabs/worktabs/pull/322))
- distinguish recorded and active days in Harness reports ([#321](https://github.com/worktabs/worktabs/pull/321))
- keep Claude busy until its last background agent finishes ([#301](https://github.com/worktabs/worktabs/pull/301))
- retry repository settings without cloning again ([#300](https://github.com/worktabs/worktabs/pull/300))
- protect the last complete session during tab restore ([#299](https://github.com/worktabs/worktabs/pull/299))
- keep saved conversations pending during slow tab startup ([#298](https://github.com/worktabs/worktabs/pull/298))

### Performance
- Skip unchanged sidebar renders and expansion saves ([#307](https://github.com/worktabs/worktabs/pull/307))
- Reuse folder presence checks within one session restore ([#306](https://github.com/worktabs/worktabs/pull/306))
- Index open folders once per sidebar snapshot ([#305](https://github.com/worktabs/worktabs/pull/305))
- Batch repository cache writes during worktree refreshes ([#304](https://github.com/worktabs/worktabs/pull/304))

### Refactoring
- Replace saved files through a shared writer ([#308](https://github.com/worktabs/worktabs/pull/308))
- Share activity marks and separate selection from quota warnings ([#303](https://github.com/worktabs/worktabs/pull/303))

### Documentation
- limit manual macOS CI to changes that need it ([#297](https://github.com/worktabs/worktabs/pull/297))

## [0.21.2] - 2026-12-15

### Bug fixes
- guide GitHub sign-in and prevent white flashes on reload ([#269](https://github.com/worktabs/worktabs/pull/269))

## [0.21.1] - 2026-12-15

### Bug fixes
- preserve harness records across failed writes ([#246](https://github.com/worktabs/worktabs/pull/246))
- keep the sidebar working when an update fails to start ([#238](https://github.com/worktabs/worktabs/pull/238))

### Performance
- read each extension source once per update check ([#239](https://github.com/worktabs/worktabs/pull/239))

### Refactoring
- centralize sidebar expansion state ([#245](https://github.com/worktabs/worktabs/pull/245))
- extract window creation and startup from main ([#244](https://github.com/worktabs/worktabs/pull/244))
- separate the title bar from the Harness report ([#243](https://github.com/worktabs/worktabs/pull/243))
- centralize navigation between Code, Agents and GitHub ([#242](https://github.com/worktabs/worktabs/pull/242))
- coordinate extension staging and updates ([#241](https://github.com/worktabs/worktabs/pull/241))
- centralize extension selection and inventory ([#240](https://github.com/worktabs/worktabs/pull/240))

## [0.21.0] - 2026-12-15

### Features
- browse the active GitHub repository in Worktabs ([#220](https://github.com/worktabs/worktabs/pull/220))
- combine Sessions, Office, Rungraph and Harness under Agents ([#223](https://github.com/worktabs/worktabs/pull/223))
- show session and Office scope in the viewer tabs ([#222](https://github.com/worktabs/worktabs/pull/222))
- restrict file and network access for Office and Rungraph ([#219](https://github.com/worktabs/worktabs/pull/219))
- open conversations from Sessions and remove Zoetrope ([#218](https://github.com/worktabs/worktabs/pull/218))

### Performance
- release Harness report data when leaving the report ([#226](https://github.com/worktabs/worktabs/pull/226))
- release the dialog view when the last prompt closes ([#225](https://github.com/worktabs/worktabs/pull/225))
- inspect VSIX manifests and compare files without loading the whole archive ([#221](https://github.com/worktabs/worktabs/pull/221))

### Documentation
- remove the local task worktree after a PR is merged or closed ([#224](https://github.com/worktabs/worktabs/pull/224))

## [0.20.0] - 2026-12-14

### Features
- open visualizers directly from fixed tabs ([#204](https://github.com/worktabs/worktabs/pull/204))

### Performance
- move tab preparation and state writes off the main thread ([#205](https://github.com/worktabs/worktabs/pull/205))
- show the empty window in the header renderer ([#203](https://github.com/worktabs/worktabs/pull/203))
- skip unused extension snapshots during startup ([#202](https://github.com/worktabs/worktabs/pull/202))

## [0.19.0] - 2026-12-14

### Features
- compare VS Code and Open VSX versions in Settings ([#179](https://github.com/worktabs/worktabs/pull/179))
- compare live Claude Code and Codex activity in Harness ([#188](https://github.com/worktabs/worktabs/pull/188))
- check visualizer releases weekly and prepare a review PR ([#178](https://github.com/worktabs/worktabs/pull/178))
- let users disable the Visualizer and clean up unused versions ([#175](https://github.com/worktabs/worktabs/pull/175))
- explain visualizer permissions and link to the pinned source ([#174](https://github.com/worktabs/worktabs/pull/174))
- repair broken extensions without changing their source or version ([#177](https://github.com/worktabs/worktabs/pull/177))
- group self-hosted repositories by owner and label local folders ([#168](https://github.com/worktabs/worktabs/pull/168))
- credit external tools and link to their GitHub projects ([#171](https://github.com/worktabs/worktabs/pull/171))
- show conversation details in the 3D office by default ([#166](https://github.com/worktabs/worktabs/pull/166))
- view active agent sessions across open worktrees ([#162](https://github.com/worktabs/worktabs/pull/162))
- hide or move VS Code editor actions across all tabs ([#163](https://github.com/worktabs/worktabs/pull/163))

### Bug fixes
- recover local extensions after an interrupted install ([#173](https://github.com/worktabs/worktabs/pull/173))
- keep installed extensions when only their source changes ([#172](https://github.com/worktabs/worktabs/pull/172))
- refresh cached extension lists after a repair ([#170](https://github.com/worktabs/worktabs/pull/170))
- select the current conversation in Zoetrope ([#161](https://github.com/worktabs/worktabs/pull/161))
- match Rungraph sessions across Windows path spellings ([#160](https://github.com/worktabs/worktabs/pull/160))

### Refactoring
- manage Claude Code and Codex with Open VSX snapshots ([#192](https://github.com/worktabs/worktabs/pull/192))
- prepare the Codex launcher and language packs in parallel ([#190](https://github.com/worktabs/worktabs/pull/190))
- retire the standalone Harness preview and isolate legacy counts ([#189](https://github.com/worktabs/worktabs/pull/189))

### Documentation
- show visible changes in the current conversation ([#167](https://github.com/worktabs/worktabs/pull/167))
- guide agents through worktree setup and pull request reviews ([#165](https://github.com/worktabs/worktabs/pull/165))

## [0.18.0] - 2026-12-13

### Features
- open agent visualizers beside Code and Harness ([#144](https://github.com/worktabs/worktabs/pull/144))
- combine the Worktabs controls and title bar in one row ([#140](https://github.com/worktabs/worktabs/pull/140))
- set the VS Code menu bar and system colors for all tabs ([#138](https://github.com/worktabs/worktabs/pull/138))

### Bug fixes
- open settings from the title bar gear and keep tabs in place ([#142](https://github.com/worktabs/worktabs/pull/142))

## [0.17.0] - 2026-12-13

### Features
- switch between Code and Harness and open files from findings ([#135](https://github.com/worktabs/worktabs/pull/135))

### Bug fixes
- recognize the visible Codex thread while a question is pending ([#133](https://github.com/worktabs/worktabs/pull/133))

## [0.16.0] - 2026-12-12

### Features
- show a repository's harness in the app ([#130](https://github.com/worktabs/worktabs/pull/130))

### Bug fixes
- leave auto memory out of the loads a rebuild infers ([#127](https://github.com/worktabs/worktabs/pull/127))
- keep the mouse's back button from leaving a tab on its starting page ([#129](https://github.com/worktabs/worktabs/pull/129))

## [0.15.0] - 2026-12-12

### Features
- rebuild the harness record from past transcripts ([#121](https://github.com/worktabs/worktabs/pull/121))
- read the harness design and count why instructions load ([#120](https://github.com/worktabs/worktabs/pull/120))

### Bug fixes
- keep the tab filling the window after a monitor or scale change ([#123](https://github.com/worktabs/worktabs/pull/123))

### Build
- pass --publish never to the pack builds, so a release build on a tag works ([#126](https://github.com/worktabs/worktabs/pull/126))
- clear every Dependabot alert by moving to electron-builder 27 ([#124](https://github.com/worktabs/worktabs/pull/124))
- update Electron to 45.7.0 with the other minor dev updates ([#122](https://github.com/worktabs/worktabs/pull/122))

## [0.14.2] - 2026-12-12

### Bug fixes
- copy large VSIX files into WSL as a stream ([#118](https://github.com/worktabs/worktabs/pull/118))

## [0.14.1] - 2026-11-29

### Bug fixes
- count blocked hooks and every Stop hook run in the harness record ([#112](https://github.com/worktabs/worktabs/pull/112))

## [0.14.0] - 2026-11-29

### Features
- record what each repository's Claude Code sessions use ([#109](https://github.com/worktabs/worktabs/pull/109))

### Build
- bump the npm-minor group with 3 updates ([#99](https://github.com/worktabs/worktabs/pull/99))

### Chores
- load AGENTS.md in every Claude Code session ([#106](https://github.com/worktabs/worktabs/pull/106))
- check the helper version and commit prefixes with Claude Code hooks ([#104](https://github.com/worktabs/worktabs/pull/104))

## [0.13.0] - 2026-11-28

### Features
- mark the even pace on each usage bar ([#101](https://github.com/worktabs/worktabs/pull/101))
- show download progress as a bar on the pages without tabs ([#98](https://github.com/worktabs/worktabs/pull/98))
- show how far extracting code-server has gone ([#97](https://github.com/worktabs/worktabs/pull/97))
- fill the update cards' bar by how much of a download is done ([#96](https://github.com/worktabs/worktabs/pull/96))

## [0.12.1] - 2026-11-21

### Bug fixes
- give a chat's input box back to the IME after the focus moves ([#91](https://github.com/worktabs/worktabs/pull/91))
- update Claude Code in a WSL distribution that missed an update ([#89](https://github.com/worktabs/worktabs/pull/89))
- apply Codex approvals to the visible composer ([#87](https://github.com/worktabs/worktabs/pull/87))

### Documentation
- refresh the grouped sidebar screenshots ([#83](https://github.com/worktabs/worktabs/pull/83))

## [0.12.0] - 2026-11-16

### Features
- clear the filter after a click that goes to a tab ([#80](https://github.com/worktabs/worktabs/pull/80))

### Bug fixes
- give claude the app's settings before its arguments, so the folder's trust check works ([#81](https://github.com/worktabs/worktabs/pull/81))

## [0.11.1] - 2026-11-15

### Bug fixes
- mark the conversation row while a long Claude conversation is in view ([#76](https://github.com/worktabs/worktabs/pull/76))

## [0.11.0] - 2026-11-14

### Features
- group the open and other repositories in the sidebar under their owners ([#72](https://github.com/worktabs/worktabs/pull/72))
- update Codex without waiting for tabs where no Codex turn is in progress ([#71](https://github.com/worktabs/worktabs/pull/71))
- bring back each tab's Claude conversation rows after a restart, as idle rows ([#67](https://github.com/worktabs/worktabs/pull/67))

### Bug fixes
- start every WSL tab opened at once in a new distribution, installing each extension once ([#70](https://github.com/worktabs/worktabs/pull/70))
- offer no update for an agent's extensions while agents leaves the agent out ([#66](https://github.com/worktabs/worktabs/pull/66))
- draw the terminal's text at its font size again, with Electron 45.3.2 ([#65](https://github.com/worktabs/worktabs/pull/65))

## [0.10.0] - 2026-11-11

### Features
- install Codex from Open VSX by default, and keep the import as a fallback ([#59](https://github.com/worktabs/worktabs/pull/59))
- take Open VSX releases as import snapshots, so a failed update goes back without a download ([#58](https://github.com/worktabs/worktabs/pull/58))
- delete import snapshots that no record keeps, after each import and at start ([#56](https://github.com/worktabs/worktabs/pull/56))

### Bug fixes
- show Claude's monthly spend limit, and no "Usage unavailable", when an account has no 5-hour or weekly window ([#52](https://github.com/worktabs/worktabs/pull/52))

### Documentation
- link the 40-second video from the READMEs ([#57](https://github.com/worktabs/worktabs/pull/57))

### Build
- bump the npm-minor group with 5 updates ([#49](https://github.com/worktabs/worktabs/pull/49))

## [0.9.2] - 2026-11-07

### Bug fixes
- keep a repository's GitHub buttons when git fails to read its remote, and read it again later ([#47](https://github.com/worktabs/worktabs/pull/47))
- collapse a repository in the sidebar when its last tab closes ([#44](https://github.com/worktabs/worktabs/pull/44))

### Build
- bump electron from 44.9.3 to 45.2.2 ([#34](https://github.com/worktabs/worktabs/pull/34))
- bump the npm-minor group with 2 updates ([#33](https://github.com/worktabs/worktabs/pull/33))

### Chores
- look up the dialog text the app has in the close-all check ([#46](https://github.com/worktabs/worktabs/pull/46))

## [0.9.1] - 2026-11-02

### Bug fixes
- highlight a Codex subagent's row while the chat shows it, and archive subagents with their parent ([#40](https://github.com/worktabs/worktabs/pull/40))
- let updates go on without closing tabs, when the Codex extension is installed but agents leaves Codex out ([#38](https://github.com/worktabs/worktabs/pull/38))

## [0.9.0] - 2026-11-02

### Features
- highlight the conversation row that a chat in view shows, not only its worktree row ([#36](https://github.com/worktabs/worktabs/pull/36))

## [0.8.0] - 2026-10-24

### Features
- tell when an agent's chat does not start in a tab, and offer to go back to the previous version of its extension ([#25](https://github.com/worktabs/worktabs/pull/25))

### Bug fixes
- update Electron to 44.9.3, and undici and fast-uri, for their security fixes ([#29](https://github.com/worktabs/worktabs/pull/29))
- keep a Codex version whose chat does not start from replacing one that works ([#19](https://github.com/worktabs/worktabs/pull/19))
- keep what VS Code saved last, such as a closed side bar, when its tab closes ([#22](https://github.com/worktabs/worktabs/pull/22))
- give the Codex chat a minute to start before putting a new worktree's task in it, so that the task lands on a busy machine ([#24](https://github.com/worktabs/worktabs/pull/24))
- keep Codex's chat from appending thousands of modulepreload links, so that its chat starts and the tab keeps working ([#23](https://github.com/worktabs/worktabs/pull/23))
- give each webview a process of its own, so that a busy chat no longer stops the whole tab ([#21](https://github.com/worktabs/worktabs/pull/21))

### Refactoring
- wait in the chat's page for the Codex thread a conversation row asked for ([#27](https://github.com/worktabs/worktabs/pull/27))
- wait in the chat's page for the composer and for the chat to start, rather than asking it again and again ([#26](https://github.com/worktabs/worktabs/pull/26))

### Tests
- remove the self-update tests' temporary folders after each test ([#31](https://github.com/worktabs/worktabs/pull/31))

### Chores
- check the conversation rows with Claude Code's chat in the side bar, and press approvals once Claude Code takes them ([#30](https://github.com/worktabs/worktabs/pull/30))
- find the Claude chat's "New session" button by its label in the dev checks ([#28](https://github.com/worktabs/worktabs/pull/28))

## [0.7.0] - 2026-10-24

### Features
- show the version of Worktabs at the end of the "…" menu ([#17](https://github.com/worktabs/worktabs/pull/17))

### Bug fixes
- install for the current user only, so that Worktabs can update itself ([#16](https://github.com/worktabs/worktabs/pull/16))

## [0.6.0] - 2026-10-24

### Features
- check for new versions of Worktabs and update it from the sidebar ([#12](https://github.com/worktabs/worktabs/pull/12))

### Chores
- stop the smoke check from planning a worktree before its dialog is up ([#13](https://github.com/worktabs/worktabs/pull/13))

## [0.5.2] - 2026-10-22

### Bug fixes
- let the Claude Code panel sign in, by not adding --settings to claude's subcommands ([#9](https://github.com/worktabs/worktabs/pull/9))

## [0.5.1] - 2026-10-20

### Bug fixes
- install extensions behind proxies that inspect HTTPS, and show the real error ([#6](https://github.com/worktabs/worktabs/pull/6))

## [0.5.0] - 2026-10-18

### Build
- bump electron from 44.7.0 to 44.7.2 in the npm-minor group ([#1](https://github.com/worktabs/worktabs/pull/1))

### CI
- bring back the Windows and macOS CI and the releases from tags ([#3](https://github.com/worktabs/worktabs/pull/3))
- run the checks on every pull request, since main requires them ([#2](https://github.com/worktabs/worktabs/pull/2))

### Chores
- start the public repository from Worktabs 0.4.0


