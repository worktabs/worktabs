# WSL のリポジトリ

[English](../wsl.md) | **日本語**

WSL の中のリポジトリ（`\\wsl.localhost\<ディストリ名>\...`）も、タブで開けます。VS Code の WSL 拡張と同じ形で、アプリの画面は Windows のまま、code-server（Linux 版）を WSL の中で動かします。WSL の中にも git が要ります。

このディストリや、ほかの PC のディストリを SSH で使うときは、[SSH でリポジトリを開く](ssh.md)を見てください。

## 開き方

- 一覧は、選んだディストリを読みます。設定の `repoSources` に `"wsl:<ディストリ名>"` と書いたものです（例: `["ghq", "wsl:Ubuntu-24.04"]`）。
  - ディストリに ghq が入っていれば、その中で `ghq list` を動かします。ghq は、シェルの起動ファイルで PATH に入るもの（`~/go/bin` など）でも構いません。
  - ghq がなければ、Windows と同じように、そのディストリの ghq のルートの下からリポジトリを探します（[usage.md](usage.md#リポジトリ)）。ルートは `GHQ_ROOT`、なければすべての `ghq.root`、それもなければ `~/ghq` で、ほかに `ghq.<url>.root` のフォルダも見ます。どれもシェルの環境で読みます。
  - どちらも、アプリが毎回渡す 1 つの `sh` のスクリプトで動きます。ディストリには何も入れず、何も書きません。要るのは `sh`・`find`・`git` だけです。
- まだ選んでいないディストリが入っていると、サイドバーの下端のカードで、スキャンするかを聞きます。入っているディストリは、`wsl.exe -l -q`（WSL を起動しません）で調べます。Docker Desktop のディストリは除きます。新しいディストリがいくつかあるときは、1 つずつ聞き、あといくつ待っているかを出します。
  - 「スキャンする」は、`repoSources` に `"wsl:<ディストリ名>"` を足し、すぐそのディストリを読みます。
  - 「スキャンしない」は、設定の `ignoredRepoSources` に `"wsl:<ディストリ名>"` を足し、もう聞きません。
  - × は、次に起動するまでカードを閉じます。
  - あとで答えを変えるときは、「設定 > リポジトリの場所」でそのディストリのチェックを付け外しします（[usage.md](usage.md#読み先を選ぶ)）。
- 前の版は、すべてのディストリを読んでいました（`repoSources` の `"wsl"`。既定の `["ghq", "wsl"]` にも入っています）。新しい版で最初に起動したときに、前回の一覧でリポジトリがあったディストリごとに `"wsl"` を `"wsl:<ディストリ名>"` に置き換えて、保存します。同じリポジトリが出て、ほかのディストリはカードで聞きます。それからは、`"wsl"` は何も読みません。設定ファイルが `"repoSources": ["ghq"]`（前の版の「リポジトリを追加…」が書いたもの）なら、カードでディストリごとに一度聞きます。
- 選んだディストリがもう入っていないときは、`repoSources` には残しますが読まず、そのリポジトリは一覧から外れます。`wsl.exe` が応答しないときは、選んだディストリをそのまま読みます。
- 起動したときは、前回リポジトリがあったディストリでだけ、エージェント（[architecture.md](architecture.md)）を立ち上げます。ほかのディストリは、一覧を読み直すときに見るだけです。
- WSL が入っていない PC では、何も聞かず、何も読みません（エラーも出さず、起動も遅れません）。
- 「リポジトリを追加…」「フォルダを開く…」で、エクスプローラーの「Linux」から WSL の中のフォルダを選んでも構いません。

サイドバーでは、WSL のリポジトリの行に「WSL」と出ます（マウスを乗せるとディストリ名が出ます）。Windows のリポジトリには出ません。同じ owner の Windows と WSL のリポジトリは、1 つの owner の行にまとまります（[usage.md](usage.md#owner)）。

## クローンする

サイドバーの「クローンしていないリポジトリ」（[usage.md](usage.md#クローンしていないリポジトリ)）から、WSL の中にもクローンできます。「＋」のメニューの「リポジトリをクローン…」（[usage.md](usage.md#url-でクローン)）で、「クローン先」に「WSL: <ディストリ名>」を選べば、どのリポジトリでも URL でクローンできます。

- クローンのボタンを押すと、クローン先を「Windows」「WSL: <ディストリ名>」から選ぶメニューが出ます。
  - WSL の候補は、入っているすべてのディストリ（`wsl.exe -l -q`。Docker Desktop のものを除く）です。ghq が入っているかや、`repoSources` の中身は問いません。起動したときと、メニューを開くたびに読むので、その間に入れたディストリは次から出ます。調べるときに WSL は起動しません。
  - 候補が Windows だけなら、メニューは出ずに、すぐ Windows にクローンします。
- ghq が入っていれば、その中で `ghq get` を動かします。ghq は、シェルの起動ファイルで PATH に入るもの（`~/go/bin` など）でも構いません。
- ghq がなければ、WSL の中の git で `git clone` します。クローン先は、そのディストリで ghq が使うはずのルート（そこでの `GHQ_ROOT` か `ghq.root`。シェルの環境で読みます）の下の、ghq と同じ並びです。ルートのないディストリに初めてクローンするときは、[ルートのダイアログ](usage.md#ルートのダイアログ)でルートを聞き（最初はそのディストリの `~/ghq`）、ディストリの中で `git config --global --add ghq.root` で保存します。次からは聞かずにそこへクローンします。欄にフォルダがないときは、「参照…」はディストリの `/home` で開きます。欄には `\\wsl.localhost\<ディストリ名>\...` のパスが入り、その下に Linux のパスが出ます。
- まだ選んでいないディストリにクローンすると、そのディストリを選んだことになります。`repoSources` に `"wsl:<ディストリ名>"` を足し（`ignoredRepoSources` からは外し）、リポジトリが一覧に出続けるようにします。設定ファイルに書けないときは、代わりにクローンしたフォルダを設定の `repos` に足します。
- https か SSH かは、WSL の中の gh の設定（`gh config get git_protocol`）に合わせます。gh がなければ https です。
- 認証は、WSL の中の git の設定を使います。Windows の gh のサインインや Git Credential Manager とは別なので、private のリポジトリは、WSL の中で `gh auth login` と `gh auth setup-git` をしておくか、WSL の git から Windows の Git Credential Manager を使うように設定します。
- 一覧に出すリポジトリ自体は、Windows の gh に聞きます（WSL の中の gh には聞きません）。クローン済みかは、Windows と WSL のどちらのリポジトリとも比べます。

## タブの中で WSL で動くもの

タブでは、画面以外がすべて WSL の中で動きます。

- VS Code のターミナルは WSL のシェルで開き、作業フォルダは worktree の Linux のパスです。
- Claude Code 拡張は Linux 版を入れ、claude も WSL の中で動きます。claude の Bash ツール、hooks のコマンド、MCP サーバーも WSL の中です。会話の履歴と設定は WSL の `~/.claude` です。
- Claude Code の会話の記録（会話の行に使います）と、ハーネスのビューに出すハーネスのファイル（リポジトリと `~/.claude` の指示のファイル・ルール・スキル・設定）は、ディストリの中のエージェントを通して読みます。Windows から `\\wsl.localhost` を通して読むより速いためです。そのディストリのタブがまだ 1 つも起動しておらず、エージェントが動いていないときは、前と同じく `\\wsl.localhost` を通して読みます。読んでもディストリは起動しません。
- 設定で Claude Code か Codex に[ローカル MCP](local-mcp.md#claude-code-と-codex-に-worktabs-のツールを使わせる)を使わせると、WSL のタブでもつながります。その要求は、ディストリの中のエージェントを通して Worktabs に届きます。WSL の Claude Code と Codex の会話は、メッセージや割り当ての報告も、エージェントを通して受け取ります。
- ソース管理の git、タスク、言語サーバーなどの拡張も WSL の中で動きます。
- PATH は WSL のターミナルと同じです。code-server は、拡張ホストのためにログインシェル（`$SHELL -i -l`）から環境変数を読みます（VS Code のサーバーと同じ）。nvm で入れた node なども見えます。
- ターミナルの `code <ファイル>` は、そのタブで開きます。`code <フォルダ>` は、新しいタブで開きます。

サイドバーの worktree の追加・削除、ブランチ名、GitHub のボタン（`git remote` と `gh`）も、WSL の中の git・gh で動きます。

タブのメニューの「Linux のパスをコピー」で、WSL の中のパス（`/home/...`）をコピーできます。「パスをコピー」は `\\wsl.localhost\...` です。

VS Code の設定は、Windows のリポジトリと同じく、同じリポジトリの worktree のタブで共有します（[usage.md](usage.md#vs-code-の設定)）。Windows のリポジトリのタブとは共有しません。共有の内容は Windows のデータフォルダ（`repos\`）に置き、各タブの WSL の `~/.worktabs/instances/<タブID>/User` に書きます。

## 初めて使うとき

- 初めて WSL のタブを開くときに、code-server の Linux 版（約 210 MB）を Windows でダウンロードして、WSL の `~/.worktabs/code-server` に展開します。タブのページには、それぞれの進み具合に合わせて伸びるバーが出ます。拡張も、Windows のタブと同じ版を WSL の `~/.worktabs/extensions` に入れます。その間に同じディストリで開いたほかのタブは、これを待ってから起動します。
- Claude Code だけは別で、WSL は Open VSX の最新のリリースを取ります。Windows のタブの Claude Code が WSL のものより新しいときは、そのディストリのタブが 1 つも動いていない状態で次にタブが起動するときに、WSL はまた最新を取ります。
- claude のログインは、WSL の `~/.claude` で別に必要です（WSL のターミナルで `claude` を一度起動してログインします）。
- WSL が止まっているときは、最初のタブの起動に数秒余計にかかります。

- WSL のタブの Claude からは、まだ使用量を受け取りません（[usage.md](usage.md#claude-の使用量)）。

## Worktabs をディストリから取り除く

Worktabs がディストリに置くものは、すべて `~/.worktabs` にあります。パッケージは入れず、ほかの node も使わず、ディストリのシェルのプロファイルや設定も変えません。中身は次のとおりです。

| 場所 | 中身 |
|---|---|
| `bin/` | WSL のエージェント（`wsl-agent.js`）と claude のラッパー（`claude-wrap`）。エージェントが起動するときに書き直します |
| `hook-settings.json` | Worktabs が始める会話に `--settings` で足す Claude Code の hooks |
| `code-server/` | code-server の Linux 版と、それに付いてくる node。エージェントはこの node で動きます |
| `code-server.yaml`・`install/`・`vsix/`・`unpinned-extensions.json` | code-server の設定と、拡張を入れるのに要るもの |
| `extensions/` | そのディストリのタブの拡張 |
| `instances/<タブID>/` | タブごとの VS Code のユーザーデータ。設定と Codex のラッパーもここです |
| `team-readers/` | 「チーム」のビューがそのディストリの会話を読むためのもの |
| `ssh/<ホスト>/` | SSH でつなぐホストの、同じファイル。そのホストに置きます（[ssh.md](ssh.md)） |

取り除くには、そのディストリのタブを閉じるか Worktabs を終了してから、ディストリの中で次を実行します。

```sh
rm -rf ~/.worktabs
```

[ssh.md](ssh.md#この-pc-の-wsl-につなぐ) でそのディストリ自身への SSH を用意したときは、そこに書いてあるとおり `~/.worktabs-sshd` も消します。次に WSL のタブを開くと、ファイルはまた置かれます。

Claude Code と Codex が自分で書くもの（`~/.claude`（サインインと会話の履歴）や `~/.codex` など）は、それぞれのものなので残ります。

WSL で確かめた環境は [limitations.md](limitations.md) に、仕組みは [architecture.md](architecture.md#wslwindows) にあります。
