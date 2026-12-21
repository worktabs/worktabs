# 設定とデータフォルダ

[English](../config.md) | **日本語**

## 設定ファイル

どの設定も「Worktabs の設定」（タイトルバーの歯車）で変えられるので、このファイルを編集する必要はありません。ファイルは、値を手で直すときなどの逃げ道として残しています。設定に場所がないのは `codeServerVersion` と `controlPort` だけで、これらは更新と開発が書きます。

| 起動のしかた | 設定ファイル |
|---|---|
| インストール版・zip 版（Windows） | `%APPDATA%\Worktabs\config.json` |
| Worktabs.app（macOS） | `~/Library/Application Support/Worktabs/config.json` |
| `npm run try`（[install.md](install.md#自分でビルドした-worktabs-を更新する)） | `%LOCALAPPDATA%\Worktabs-try\config.json` |
| `npm start`（[development.md](development.md)） | リポジトリの `config.local.json` |

- 環境変数 `WORKTABS_CONFIG` があれば、どの起動のしかたでも、そのパスを使います。
- タイトルバーの歯車をクリックし、「設定ファイルを開く」を選ぶと編集できます。サイドバーの絞り込みの横の「＋ > リポジトリを追加…」は、リポジトリをファイルに足します。「設定 > リポジトリの場所」は、`repoSources`・`ignoredRepoSources`・`repos`・`unclonedRepos`・`hiddenGithubOwners`・`githubHosts` を書きます（[usage.md](usage.md#読み先を選ぶ)）。「設定 > エージェント」は `permissionMode` と `idleSuspendMinutes` を、「設定 > 外観」は `locale` を、「保存」を押したときに書きます。「設定 > 拡張と更新」は、`updateCheck` と `extensions` をすぐに書きます（[extensions.md](extensions.md#ページの設定)）。
- 書いていない項目は既定値になります。書き方の例は [config.example.json](../../config.example.json) です。
- `restrictExtensionGallery`・`sidebarWidth`・`extensionsDir`・`codeServerDir`・`wslCodeServerDir`・`pasteFallback` はなくなりました（#517）。ファイルに残した値は無視し、そのまま残します。Worktabs は、管理する拡張の版をいつも固定し、サイドバーはダブルクリックで 260 ピクセルに戻り、拡張はデータフォルダの `extensions` に置き、タブは Worktabs がダウンロードして確かめた code-server で動き、Ctrl+V はページに任せます。
- `harnessRecord`・`visualizer`・`branchAgent` もなくなりました（#517）。ファイルに残した値は無視し、そのまま残します。Worktabs は、ファイルに `harnessRecord: false` が残っていても、エージェントの記録（[データフォルダ](#データフォルダ)で「エージェントの記録」と印を付けたファイル）をいつも残します。「エージェント」には、ビューアー（チームと Rungraph）がいつも出ます。どちらも、カードで「ダウンロードして起動」を選んだときにだけダウンロードします（[usage.md](usage.md#ビューアー)）。ブランチ名は、既定のエージェント（`defaultAgent`）が考えます。

| キー | 意味 |
|---|---|
| `repoSources` | サイドバーのリポジトリ一覧の取得元。`"ghq"`（`ghq list`。ghq がなければ ghq のルートの下のリポジトリ。[usage.md](usage.md#リポジトリ)）、`"wsl:<ディストリ名>"`（その WSL のディストリの中で同じこと。例: `"wsl:Ubuntu-24.04"`。[wsl.md](wsl.md#開き方)）、`"ssh:<別名>"`（その [SSH のホスト](ssh.md)で同じこと）。既定は `["ghq", "wsl"]`。`"wsl"`（前の版の、すべてのディストリ）は、最初の起動で、前回の一覧でリポジトリがあったディストリに置き換え、それからは何も読まない。入っている WSL のディストリのうち、ここにも `ignoredRepoSources` にもないものは、サイドバーのカードで聞き、「スキャンする」でここに足す。「設定 > リポジトリの場所」で、これらの取得元のチェックを付け外しできる。Windows 以外では、`"wsl"` で始まる取得元は読みにいかない |
| `ignoredRepoSources` | サイドバーで「スキャンしない」と答えた WSL のディストリ。`"wsl:<ディストリ名>"` と書く（既定 `[]`）。読みにいかず、サイドバーでもう聞かない。「設定 > リポジトリの場所」でチェックを外したディストリも、ここに足す。また聞いてほしいときは消す。読むときは、設定でチェックを付ける（か `repoSources` に移す） |
| `repos` | 手で追加したリポジトリ。`ssh://別名/絶対パス` と書く [SSH のリポジトリ](ssh.md)も含む。「＋ > リポジトリを追加…」で足す。「設定 > リポジトリの場所」の「手動で追加したリポジトリ」に並び、「追加…」で足し、「リストから外す」で外す（フォルダは残る） |
| `githubHosts` | GitHub とみなすホストを足す（例: `["git.example.co.jp"]`）。github.com、`github.` で始まるホスト、`<テナント>.ghe.com`、gh がサインインしているホストは、書かなくても GitHub とみなす。gh を使わない GitHub Enterprise Server のためのもの（[architecture.md](architecture.md#github-のボタン)）。「設定 > リポジトリの場所」の「GitHub Enterprise Server のホスト」で一覧を編集できる |
| `unclonedRepos` | サイドバーに「クローンしていないリポジトリ」を出す（既定 `true`。[usage.md](usage.md#クローンしていないリポジトリ)）。`false` なら、gh にも聞かず、ほかの節の owner の行は、どの owner が自分のアカウントかを知らない（[usage.md](usage.md#owner)）。「設定 > リポジトリの場所」の「クローンしていないリポジトリを表示する」で決める |
| `hiddenGithubOwners` | 「クローンしていないリポジトリ」に出さない owner。`"<owner>"`（どのホストでも）か `"<ホスト>/<owner>"`（例: `["big-org", "ghe.example.com/team"]`）。大文字小文字は区別しない。リポジトリの多い org を外すためのもの。owner の行の右クリックの「この owner を出さない」でも足せる。「設定 > リポジトリの場所」の「非表示にしたオーナー」に並び、「表示」で外す |
| `codeServerVersion` | データフォルダの `code-server` にダウンロードする code-server の版（既定 `4.139.1`。動作を確認した版）。ダウンロードしたものは、GitHub がそれについて公開している SHA-256 と照らし合わせる。サイドバーから更新すると、アプリが新しい版を書き込む。WSL にも同じ版の Linux 版を入れる。設定にはない。更新が書く |
| `previewReleases` | Worktabs の更新の確認に、プレビュー版も含める（既定 `false`）。設定の「プレビュー版を受け取る」が、すぐに保存する。[安定版に戻す方法](usage.md#プレビュー版)も見てください |
| `updateCheck` | 起動時に、Worktabs・code-server・拡張の新しい版を GitHub と Open VSX に確認する（既定 `true`）。Worktabs が動いている間の確認も、これで有効になる（Worktabs は 1 日 2 回、インポートした拡張の新しい版は 1 分ごと）。`false` なら、歯車で設定を開き、アプリは「Worktabs の更新を確認」で、code-server と拡張は「拡張と更新」で確認する。「設定 > 拡張と更新」の「起動時に更新を確認する」で決める。動いている間の確認も、起動し直さずにこれに従う |
| `minimumReleaseAge` | code-server や拡張のリリースを、Worktabs が出したり入れたりするまでに、公開されてから経っている必要のある日数。Worktabs は、十分に古いもののうち最新のリリースを取る。既定は、Claude Code と Codex が 2 日、ほかは 7 日。すべてに同じ数を使うか、`{ "default": 7, "code-server": 14, "anthropic.claude-code": 1 }` のような例外のオブジェクトを書く。`0` なら、急ぎの修正のときなどに、新しいリリースをすぐ取る。「設定 → 拡張と更新」でも編集できる（[extensions.md](extensions.md#公開からの最短の日数)） |
| `extensions` | 拡張フォルダになければ Open VSX から入れる、追加の拡張の ID。インポートで入手元を固定した拡張は除く。言語パックは自動で加える（[extensions.md](extensions.md)）。「設定 > 拡張と更新」の「追加でインストールする拡張 (Open VSX)」に並び、1 つを足して（インストールもする）、アンインストールせずに一覧から外せる。エージェント自身の拡張はそこには並ばない。それは `agents` で決まる |
| `editorSettings` | WSL を含む[外観](#外観)と[すべてのタブの VS Code の設定](#すべてのタブの-vs-code-の設定)。既定と違う値だけを保存する |
| `agents` | `["claude"]`、`["codex"]`、`["claude", "codex"]` のいずれか。初回起動時か「設定 > エージェント」で選ぶ |
| `defaultAgent` | 複数のエージェントを有効にしているときに、新しいタブで開くエージェント（`"claude"` か `"codex"`）。ブランチ名もこのエージェントが考える。「設定 > エージェント」の「新しいタブの既定エージェント」で決める |
| `locale` | アプリと VS Code の表示言語（既定は空）。空なら OS の優先する言語に従う。そのうちアプリにある最初の言語（英語か日本語）、なければ英語で、VS Code も同じ言語になる。アプリ自身のメニュー・ダイアログ・メッセージは英語か日本語で、ほかの言語（`de`・`zh-cn` など）なら VS Code はその言語、アプリ自身は英語になる。VS Code に要る言語パックは自動で入れる。「設定 > 外観」の「表示言語」で、システムに従う・英語・日本語から選ぶ（ここに書いたほかの言語は、そのまま出て、変えない限り残る）。新しい言語は、Worktabs を起動し直すと効く |
| `permissionMode` | 新しい会話の初期権限モード（`auto`・`manual`・`acceptEdits`・`plan`）。既定は `auto`。空にすると Manual で始まる。Claude Code を有効にしている間は、「設定 > エージェント」の「Claude Code の新しい会話の権限モード」で決める。空の値は Manual と出て、変えない限り空のまま残る。「保存」のあと、開いているタブの次の新しい会話から新しいモードで始まる（補助拡張の準備ができていないタブは、次の起動から）。今ある会話はそのまま |
| `codexApprovalMode` | Codex の新しい会話の承認の初期設定。`"auto-review"`（既定）か `"manual"`。自動審査で **Approve for me** を選ぶのは、使っている拡張がそれを出していて、許しているときだけ。「設定 > エージェント」の「Codex の新しい会話の承認」で決める |
| `idleSuspendMinutes` | 非アクティブで、作業中・承認待ち・未読がないタブを、この分数で自動休止する（`0` で無効で、これが既定。最大 `1440`）。「設定 > エージェント」の「使っていないタブを休止するまで (分)」で決め、新しい値は起動し直さずに効く |
| `stalledDays` | プロンプトもコミットもファイルの変更もないまま、この日数がたった会話や worktree を、ダッシュボードが止まっているものとして並べる（既定 `7`、`1`〜`365`）。「Worktabs の設定 > エージェント」でも編集できる（[usage.md](usage.md#止まっている会話と-worktree)） |
| `controlPort` | 開発用の制御ポート（[development.md](development.md)）。普段は設定せず、設定の画面にもない |

設定のダイアログでは、「使うエージェント」にエージェントごとのチェックボックスがあります。1 つ以上のエージェントを有効にでき、少なくとも 1 つは有効のまま残ります。「新しいタブの既定エージェント」の選択肢には、有効にしたエージェントだけが出ます。

初回起動時に選んだエージェントが、新しいタブで開き、ブランチ名を考えます。両方を使う場合は「両方のエージェントを有効にする」にチェックを入れてから選びます。選ばずに終了すると、次回また選べます。エージェントの設定、`extensions` 内のエージェント拡張、保存済みの `tabs.json` のいずれかがあれば、選択画面は出ません。エージェント設定のない旧版のセッションでは、これまでどおり Claude Code を使います。

保存して起動し直しても、既存のタブと会話の行は、それぞれのエージェントのままです。WSL では、そのディストリのタブが起動するときに Open VSX から Linux 向けの拡張を別に取り、WSL の中でのサインインも別に要ります。エージェントを一つだけ使う設定例は [config.codex.example.json](../../config.codex.example.json) です。

「Worktabs の設定 > 拡張と更新」では、拡張の入手元・版・インポート・更新を扱います。Open VSX から入れた拡張は、どちらも Worktabs が更新を管理します。デスクトップの VS Code と VSIX からインポートした拡張は、ときどき入手元で更新して、インポートし直す必要があります。Worktabs は、これらを Microsoft Marketplace から取得しません（[extensions.md](extensions.md)）。

`permissionMode` が要る理由は [limitations.md](limitations.md) にあります。この設定は Claude Code だけに効きます。Codex の承認とサンドボックスは Codex の別の設定なので、Worktabs は同じ選択肢としては出しません。

「Worktabs の設定 > エージェント > Codex の新しい会話の承認」で、Codex の承認の扱いを Claude とは別に保存できます。この設定は、すべての Worktabs のタブで、見えている新しい空の Codex の入力欄に効きます。起動し直したあとや、タブを開き直したあとも同じです。見えないまま残してあるチャットでは、初期設定を使い切りません。権限の選択メニューが 2 つ以上見えているときは、1 つに見分けられるまで待ちます。入力欄を開いている間に設定を変えたときは、次の新しい会話から効きます。再開した会話は、選んであったモードのままです。Full Access とカスタムのプロファイルもそのまま残します。権限の選択メニューを開くと、初期設定よりそちらが優先します。ふつうの入力や、ほかの場所のクリックでは取り消しません。

実際に効いているモードは、Codex の権限の切り替えに出ます。拡張が古い、その機能を使えない、管理ポリシーで制限されている、権限の選択メニューを見分けられない、のどれかのときは、拡張の今のモード（ふつうは **Ask for approval**）のままです。古い app-server には、対応していない審査の値を渡しません。拡張の更新、インポートし直し、前の版に戻したときを含め、webview が起動し直すと、使っている選択メニューを確かめ直します。ローカルのタブと WSL のタブは、それぞれの環境で使っている拡張と実行環境を使います。

Worktabs は、拡張自身の承認の選択肢を選ぶだけです。Codex 全体の設定を変えたり、別の CLI を入れたり、承認の求めに自分で応じたり、Full Access を選んだりはしません。[自動審査](https://learn.chatgpt.com/docs/sandboxing/auto-review)はサンドボックスを保ったまま、対象になる求めを審査役に回します。拒否されたときやエラーのときは、求めた操作は行われません。

Codex を有効にすると、Worktabs は、各タブの VS Code で Codex のエディタの設定もいくつか管理します。Codex のパネルは Worktabs が開くので、`chatgpt.openOnStartup` を `false` にします。`chatgpt.localeOverride` は VS Code の表示言語にします。英語のときは、この設定を消します。

`chatgpt.runCodexInWindowsSubsystemForLinux` も `false` にします。Windows で動かすか WSL で動かすかは、Worktabs が、Windows のタブを開くか WSL のタブを開くかで決めます。Codex 拡張が Windows のタブを WSL に振り向けることはさせません。

Worktabs は、Codex の `config.toml` を書きません。Codex のモデル、承認のポリシー、サンドボックスのモード、MCP サーバー、パーソナライズ、ログインは、Codex の側にあります。こうして、Claude Code の権限モードと、Codex 自身の承認とサンドボックスのしくみを混ぜないようにしています。[ローカル MCP](local-mcp.md#claude-code-と-codex-に-worktabs-のツールを使わせる)で Codex に Worktabs のツールを使わせるときは、Worktabs が起動する app-server ごとに、`-c` の上書きで自分のサーバーを足します。`config.toml` はそのままです。

ブランチ名を考えるときは、既定のエージェントの、Worktabs で使っている拡張に付属する実行ファイルを使います。どちらのエージェントでも、`PATH` に別の `codex` や `claude` は要りません。拡張の更新、インポートし直し、前の版に戻したときは、そのあとのブランチ名を考えるときに使う実行ファイルも入れ替わります（[extensions.md](extensions.md)）。

WSL のリポジトリでは、そのリポジトリのディストリの `~/.worktabs/extensions` に入れた Linux 向けの拡張を使います。Codex は、そのディストリでタブを開くと Open VSX から入ります。先に、対応する Linux 向けの Codex 拡張をインポートしても構いません。Claude は、そこで Linux 向けの Open VSX の拡張を使います。WSL でブランチ名を考えるときは、Windows の実行ファイルも、Windows でログインした認証情報も使いません。

worktree の追加のダイアログは、拡張のファイルがないときの直し方と、認証がないか期限が切れているときのサインインのしかたを示します。サインインは、ローカルの Worktabs のタブか、対応する WSL のディストリのタブで、そのエージェントのチャット欄から行います。そのほかの理由で実行に失敗したときは、CLI のエラーメッセージをそのまま出します。起動時と設定の保存時に出す Codex のブランチ名の警告は、ローカルの拡張の実行ファイルを確かめます。ブランチ名を考えるときは、選んだリポジトリの環境を確かめます。

## 外観

「Worktabs の設定 > 外観」を開くと、Worktabs のウィンドウと、WSL を含むすべてのタブの VS Code の色を選べます。Worktabs の設定の節は、ダイアログの左に縦に並びます。

「カラーテーマ」は「VS Code の設定に従う」から始まります。リポジトリごとに、VS Code のテーマの選択が残ります。「システムの配色に合わせる」を切ると、システムが切り替わっても変えずに、VS Code で 1 つのテーマを使います。

「Worktabs のテーマ」を選ぶと、すべてのタブで Worktabs のテーマの 1 つを使います。カードから、ダークのテーマとライトのテーマを 1 つずつ選びます。「ライトとダーク」は、システムに合わせるか、ダークかライトのテーマのままにできます。

| ダークのテーマ | ライトのテーマ |
|---|---|
| Jade: チャコールに青緑（既定） | Linen: オフホワイトにワインレッド（既定） |
| Sapphire: チャコールに青 | Mint: 白に青緑 |
| Amethyst: チャコールに紫 | Sky: 白に青 |
| Topaz: チャコールに琥珀色 | Lilac: 白に紫 |
| Rose Quartz: チャコールにローズ | Honey: 白に琥珀色 |
| Midnight: 深い藍色 | Blossom: 白にローズ |

前の版の Carbon・Fjord・Paper の系統はなくなりました。保存してあった系統は、今は Jade と Linen で Worktabs のテーマを選びます。VS Code 自身のテーマの選択で名前を選んだテーマは変えません。もう一度選ぶか、ここで「Worktabs のテーマ」を選びます。

Worktabs は、それとは別の「システムの配色に合わせる」の切り替えも覚えます。前のテーマに戻すには、「VS Code の設定に従う」を選んで保存します。設定していなかった項目も元どおりになります。「キャンセル」は下書きを捨てます。「既定値に戻す」は、下書きの中のこの節を元に戻します。

補助拡張の準備ができていれば、保存した変更はすぐに効きます。タブがまだ起動中だったとき、制限モードのとき、補助拡張がなかったときは、タブを開き直します。休止中のタブは、再開するときに反映します。元に戻すのに失敗したときは、次の起動のために元の選択を残します。

## すべてのタブの VS Code の設定

Worktabs で「Worktabs の設定 > VS Code」を開きます。この設定は、WSL を含むすべてのリポジトリとフォルダに効きます。「保存」をクリックすると、開いているタブに変更を送ります。タブを開き直すと効く変更もあります。選んだものを元に戻すには、「既定値に戻す」をクリックしてから「保存」をクリックします。

メニューバーは、全画面のとき以外は上端に出ます（`classic`）。前の配置にするには「サイドバーのボタン」（`compact`）を選びます。全画面でもメニューを出したままにしたり、必要なときだけ出したり、隠したりもできます。

「エージェントの起動ボタン」の既定は「非表示（推奨）」です。エディタの上の、Claude Code と Codex の起動ボタンを隠します。Markdown のプレビュー、エディタの分割、差分の操作、ショートカット、右のチャット欄はそのまま使えます。「表示」にすると、Worktabs が隠したボタンが戻ります。メニューを個別に変えたものは、そのまま効きます。

新しい版にすると、前の「エディタの操作ボタン → 非表示」の選択は、ツールバーをタブバーに戻し、2 つの起動ボタンだけを隠します。はっきり「タイトルバー」を選んでいたときは、そのままです。Worktabs は、「表示」を `config.json` の `editorSettings.agentLaunchButtons` に `"show"` として保存します。開いているワークベンチには、保存したときに選択を送ります。新しいタブと休止中のタブは、読み込むときに当てはめます。

Worktabs は、タブが起動するたびに、これらの設定と[外観](#外観)を当てはめます。起動したときに何を開くかなど、ほかの設定はリポジトリごとのままです。プロジェクトの `.vscode/settings.json` には手を付けません。

| VS Code の設定 | Worktabs の既定 |
|---|---|
| `window.menuBarVisibility` | `"classic"` |
| `worktabs.colorTheme` | `"vscode"`（`"worktabs"` も使える） |
| `worktabs.colorScheme` | `"system"`（`"dark"`・`"light"` も使える） |
| `worktabs.darkTheme` | `"Jade"`（か、上のほかのダークのテーマ） |
| `worktabs.lightTheme` | `"Linen"`（か、上のほかのライトのテーマ） |
| `window.autoDetectColorScheme` | VS Code に従うときは `true`。Worktabs のテーマでは、そのテーマの外観の選択を使う |
| `workbench.editor.editorActionsLocation` | `"default"` |

Worktabs は、新しいリポジトリで `security.workspace.trust.enabled` を `false` にするのをやめました。今ある値はそのまま残します。これがオフのリポジトリでワークスペースの信頼を有効にするには、VS Code のユーザー設定でオンにします。

## データフォルダ

データフォルダは、Windows では `%APPDATA%\Worktabs`、macOS では `~/Library/Application Support/Worktabs` です。`npm run try` では `%LOCALAPPDATA%\Worktabs-try`、環境変数 `WORKTABS_DATA_DIR` があればそのフォルダです。「エージェントの記録」と印を付けたものが、ダッシュボードとハーネスに出す、エージェントのセッションの記録です。Worktabs はこれをいつも残します。このコンピューターにだけ置き、外には何も送りません。中身は数・名前・時刻だけで、プロンプト・返答・ツールの中身は入りません。主な中身は次のとおりです。

| 場所 | 中身 |
|---|---|
| `local-mcp.json` | なくてもよい、[ローカル MCP のアクセスの許可](local-mcp.md)。「設定 > ローカル MCP」が書く。ないときは無効 |
| `tabs.json` | 開いていたタブとそのポート（`tabs`）、閉じたタブのポート（`ports`。フォルダごと）、リポジトリごとの最後にタブを開いていた時刻（`repoUsed`）、リポジトリごとの primary の右のチャット欄の幅（`chatWidths`。ピクセル）。ポートを覚えておく理由と、忘れるときは [architecture.md](architecture.md#code-server)、チャット欄の幅は [architecture.md](architecture.md#右のチャット欄の幅) |
| `window.json` | ウィンドウの大きさ・位置・最大化と、ドラッグで変えたサイドバーの幅 |
| `repos.json` | 最後に読んだリポジトリの一覧（`repos`）、読んだ worktree の一覧（`worktrees`）、リポジトリごとのリモート（`remotes`。プロバイダー・GitHub の URL・そのホストでの owner・URL でクローンしたものを見分けるキー（`<ホスト>/<パス>`）・公開範囲と、名前を変えた・owner を移したリポジトリの今の URL）、gh がサインインしているアカウントと、その org のリポジトリ（`owned`。このうちクローンしていないものを出す）。次の起動で、まずこれを出す |
| `theme.json` | 最後に合わせた VS Code のテーマの色 |
| `usage.json` | 最後に受け取った Claude の使用量（枠と、月の利用上限） |
| `token-usage.json` | ダッシュボードのために Claude Code と Codex のログから読んだトークンの使用量。日・フォルダ（会話が作業した worktree）・Git のブランチ・エージェント・モデルごとに、13 か月分。修正ラウンド（ターンが終わったあとに送ったプロンプト）の、日・フォルダ・ブランチ・エージェントごとの数、ログごとにどこまで読んだかと、その会話がいた worktree、フォルダごとに見つけたリポジトリ、呼び出しが向かった worktree とそのブランチ、それぞれを 1 回だけ数えるための直近 2 日の API 呼び出しの一方向のハッシュも残す。プロンプト・返答・ツールの中身は入らない（エージェントの記録。[architecture.md](architecture.md#トークンの使用量)） |
| `pull-requests.json` | ダッシュボードの PR の表示のための、GitHub の答え。リポジトリごとに、その GitHub のアドレス、最後に聞いた時刻とその結果、トークンのあるブランチごとのマージした PR（番号・題名・アドレス・マージと作成の時刻）、トークンのある PR の CI の失敗と作成後の push。30 分たつと聞き直す（エージェントの記録。[architecture.md](architecture.md#pr-ごとのトークン)） |
| `activity-time.json` | ダッシュボードの時間の表示のための、アクティビティが見たもの。日・会話・作業フォルダごとの作業と待ちの時間を 13 か月分と、起動し直しても残るように、タイムラインの直近 24 時間の区間。会話の ID は一方向のハッシュでだけ残す。題名・プロンプト・返答は入らない（エージェントの記録。[architecture.md](architecture.md#アクティビティの時間)） |
| `code-server\` | 自動で取得した code-server（今の版と、ひとつ前の版） |
| `extensions\` | 全タブで共有する拡張 |
| `extension-imports\` | インポートした拡張のスナップショット、その SHA-256 ハッシュ、プラットフォームごとの入手元の記録、元に戻すための 1 つ前のスナップショット |
| `instances\<タブID>\` | タブごとの code-server の `user-data-dir`。git のリポジトリのタブでは、`User\` の設定を下の `repos\` と同じ内容にそろえる |
| `repos\<リポジトリID>\` | リポジトリごとに、その worktree のタブで共有する VS Code の設定（`settings.json`・`keybindings.json`・`tasks.json`・`mcp.json`・`snippets\`・`prompts\`）。`repo.json` に、リポジトリのパスと、共有に加わったタブを書く。worktree を削除しても残る（[architecture.md](architecture.md#vs-code-の設定の共有)）。`harness.json` に、そのリポジトリの Claude Code と Codex のセッションが使ったものを、直近 30 日の日ごとに書く（エージェントの記録。[architecture.md](architecture.md#ハーネスの記録)） |
| `bin\` | macOS だけ。claude のラッパー（`claude-wrap` と `mac-claude-wrap.js`）。起動のたびに書き直す（[architecture.md](architecture.md#claude-のラッパー)） |
| `logs\` | ログ（下記） |

WSL のタブでは、code-server・拡張・エージェントを WSL の `~/.worktabs` に置きます（[wsl.md](wsl.md)）。

### ログ

ログは `logs\` にあります。

- `hooks.log`: Claude Code の hooks と、受け取った使用量
- `code-server-<タブID>.log`: タブごとの code-server。WSL のタブの code-server のログも、同じ名前で書きます
- `updates.log`: Worktabs・code-server・拡張の更新と、始まらなかったエージェントのチャット。Windows では、Worktabs を更新したあとの起動で、入れ替えのときに記録したことも書きます（[usage.md](usage.md#worktabs-の更新)）
- `repos.log`: リポジトリの一覧を読めなかった取得元と、その理由（WSL が入っていないなど）。公開範囲やアカウントのリポジトリを gh で読めなかったホスト、クローンに失敗したときの ghq・git の出力、GitHub のボタンのためのリモートを git で読めなかったリポジトリも
- `settings.log`: VS Code の設定をタブの間で共有できなかったときの理由
- `tabs.log`: 起動できなかったタブと、その理由（タブのページに出るメッセージ）
