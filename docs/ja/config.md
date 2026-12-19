# 設定とデータフォルダ

[English](../config.md) | **日本語**

## 設定ファイル

| 起動のしかた | 設定ファイル |
|---|---|
| インストール版・zip 版（Windows） | `%APPDATA%\Worktabs\config.json` |
| Worktabs.app（macOS） | `~/Library/Application Support/Worktabs/config.json` |
| `npm run try`（[install.md](install.md#自分でビルドした-worktabs-を更新する)） | `%LOCALAPPDATA%\Worktabs-try\config.json` |
| `npm start`（[development.md](development.md)） | リポジトリの `config.local.json` |

- 環境変数 `WORKTABS_CONFIG` があれば、どの起動のしかたでも、そのパスを使います。
- タイトルバーの歯車をクリックし、「設定ファイルを開く」を選ぶと編集できます。サイドバーの絞り込みの横の「＋ > リポジトリを追加…」は、リポジトリをファイルに足します。「設定 > リポジトリの場所」は、`repoSources` と `ignoredRepoSources` を書きます（[usage.md](usage.md#読み先を選ぶ)）。
- 書いていない項目は既定値になります。書き方の例は [config.example.json](../../config.example.json) です。

| キー | 意味 |
|---|---|
| `repoSources` | サイドバーのリポジトリ一覧の取得元。`"ghq"`（`ghq list`。ghq がなければ ghq のルートの下のリポジトリ。[usage.md](usage.md#リポジトリ)）、`"wsl:<ディストリ名>"`（その WSL のディストリの中で同じこと。例: `"wsl:Ubuntu-24.04"`。[wsl.md](wsl.md#開き方)）、`"ssh:<別名>"`（その [SSH のホスト](ssh.md)で同じこと）。既定は `["ghq", "wsl"]`。`"wsl"`（前の版の、すべてのディストリ）は、最初の起動で、前回の一覧でリポジトリがあったディストリに置き換え、それからは何も読まない。入っている WSL のディストリのうち、ここにも `ignoredRepoSources` にもないものは、サイドバーのカードで聞き、「スキャンする」でここに足す。「設定 > リポジトリの場所」で、これらの取得元のチェックを付け外しできる。Windows 以外では、`"wsl"` で始まる取得元は読みにいかない |
| `ignoredRepoSources` | サイドバーで「スキャンしない」と答えた WSL のディストリ。`"wsl:<ディストリ名>"` と書く（既定 `[]`）。読みにいかず、サイドバーでもう聞かない。「設定 > リポジトリの場所」でチェックを外したディストリも、ここに足す。また聞いてほしいときは消す。読むときは、設定でチェックを付ける（か `repoSources` に移す） |
| `repos` | 手で追加したリポジトリ。`ssh://別名/絶対パス` と書く [SSH のリポジトリ](ssh.md)も含む |
| `githubHosts` | GitHub とみなすホストを足す（例: `["git.example.co.jp"]`）。github.com、`github.` で始まるホスト、`<テナント>.ghe.com`、gh がサインインしているホストは、書かなくても GitHub とみなす。gh を使わない GitHub Enterprise Server のためのもの（[architecture.md](architecture.md#github-のボタン)） |
| `unclonedRepos` | サイドバーに「クローンしていないリポジトリ」を出す（既定 `true`。[usage.md](usage.md#クローンしていないリポジトリ)）。`false` なら、gh にも聞かず、ほかの節の owner の行は、どの owner が自分のアカウントかを知らない（[usage.md](usage.md#owner)） |
| `hiddenGithubOwners` | 「クローンしていないリポジトリ」に出さない owner。`"<owner>"`（どのホストでも）か `"<ホスト>/<owner>"`（例: `["big-org", "ghe.example.com/team"]`）。大文字小文字は区別しない。リポジトリの多い org を外すためのもの。owner の行の右クリックの「この owner を出さない」でも足せる |
| `cloneRoot` | 前の版が書いたもの。ghq がないときに、最後にクローンした場所。今は書かない。[ルートのダイアログ](usage.md#ルートのダイアログ)が初めてルートを聞くとき、このフォルダが ghq と同じ並びのルートなら、ここから始める。WSL の場所なら、そのディストリでだけ使う。ルートそのものは、ここではなく git の `ghq.root` に残す |
| `sidebarWidth` | サイドバーの既定の幅（ピクセル、既定 `260`）。サイドバーの右端をダブルクリックすると、この幅に戻る。右端をドラッグして変えた幅は `window.json` に残り、こちらより優先する（[usage.md](usage.md#幅)） |
| `codeServerDir` | 既存の code-server を使う場合に、展開したフォルダ（`lib/node.exe`、macOS では `lib/node` があるところ）を指定する。空ならデータフォルダの `code-server` に自動で取得する |
| `codeServerVersion` | 自動取得する code-server の版（既定 `4.139.1`。動作を確認した版）。サイドバーから更新すると、アプリが新しい版を書き込む。WSL にも同じ版の Linux 版を入れる |
| `wslCodeServerDir` | WSL のタブで、既存の code-server（Linux 版）を使う場合に、WSL の中の展開したフォルダを Linux のパスで指定する（`lib/node` があるところ）。空なら、WSL の中の `~/.worktabs/code-server` に自動で取得する |
| `updateCheck` | 起動時に、Worktabs・code-server・拡張の新しい版を GitHub と Open VSX に確認する（既定 `true`）。`false` なら、歯車で設定を開き、アプリは「Worktabs の更新を確認」で、code-server と拡張は「拡張と更新」で確認する |
| `minimumReleaseAge` | code-server や拡張のリリースを、Worktabs が出したり入れたりするまでに、公開されてから経っている必要のある日数。Worktabs は、十分に古いもののうち最新のリリースを取る。既定は、Claude Code と Codex が 2 日、ほかは 7 日。すべてに同じ数を使うか、`{ "default": 7, "code-server": 14, "anthropic.claude-code": 1 }` のような例外のオブジェクトを書く。`0` なら、急ぎの修正のときなどに、新しいリリースをすぐ取る（[extensions.md](extensions.md#公開からの最短の日数)） |
| `visualizer` | `false` にして起動し直すと、「エージェント」には「ハーネス」だけを出し、ビューアーのダウンロードと起動をしない（既定 `true`）。`harnessRecord` を切ると、「エージェント」は出ない |
| `harnessRecord` | リポジトリごとに、Claude Code と Codex のセッションが使ったものを、データフォルダの `repos` の下の `harness.json` に数える（既定 `true`）。数と名前だけで、このコンピューターの外には出ない。`false` なら何も記録せず、「エージェント」も出ない（[architecture.md](architecture.md#ハーネスの記録)） |
| `extensionsDir` | 全インスタンスで共有する拡張フォルダ。空ならデータフォルダの `extensions` |
| `extensions` | 拡張フォルダになければ Open VSX から入れる、追加の拡張の ID。インポートで入手元を固定した拡張は除く。言語パックは自動で加える（[extensions.md](extensions.md)） |
| `restrictExtensionGallery` | 組み込みの Open VSX のギャラリーで、Worktabs が管理する拡張の版を固定する（既定 `true`）。ほかの拡張は自由に入れられる |
| `editorSettings` | WSL を含む[すべてのタブの VS Code の設定](#すべてのタブの-vs-code-の設定)。既定と違う値だけを保存する |
| `agents` | タブで開くエージェント。既定は `["claude"]`。Codex を使うなら、`["codex"]` か `["claude", "codex"]` にする。Claude と Codex は、既定で Open VSX から入れる |
| `defaultAgent` | 複数のエージェントを有効にしているときに、新しいタブで開くエージェント（`"claude"` か `"codex"`） |
| `branchAgent` | ブランチ名を考えるエージェント（`"claude"`・`"codex"`、または `defaultAgent` に従う `"default"`） |
| `locale` | アプリと VS Code の表示言語（既定は空）。空なら OS の優先する言語に従う。そのうちアプリにある最初の言語（英語か日本語）、なければ英語で、VS Code も同じ言語になる。アプリ自身のメニュー・ダイアログ・メッセージは英語か日本語で、ほかの言語（`de`・`zh-cn` など）なら VS Code はその言語、アプリ自身は英語になる。VS Code に要る言語パックは自動で入れる |
| `permissionMode` | 新しい会話の初期権限モード（`auto`・`manual`・`acceptEdits`・`plan`）。既定は `auto`。空にすると Manual で始まる |
| `codexApprovalMode` | Codex の新しい会話の承認の初期設定。`"auto-review"`（既定）か `"manual"`。自動審査で **Approve for me** を選ぶのは、使っている拡張がそれを出していて、許しているときだけ |
| `pasteFallback` | `true` で、Ctrl+V をアプリが受けて Electron 経由で貼り付ける（実キーの Ctrl+V が効かない場合の回避策） |
| `idleSuspendMinutes` | 非アクティブで、作業中・承認待ち・未読がないタブを、この分数で自動休止する（`0` で無効） |
| `controlPort` | 開発用の制御ポート（[development.md](development.md)）。普段は設定しない |

設定のダイアログでは、「使うエージェント」にエージェントごとのチェックボックスがあります。1 つ以上のエージェントを有効にでき、少なくとも 1 つは有効のまま残ります。「新しいタブの既定エージェント」と「ブランチ名を考えるエージェント」の選択肢には、有効にしたエージェントだけが出ます。

Codex だけを使う例は [config.codex.example.json](../../config.codex.example.json) です。Codex を有効にして、Worktabs が Open VSX から入れるのを待ち（または対応する Codex 拡張をインポートし）、そのチャット欄でサインインします。両方のエージェントを使うには、`agents` を `["claude", "codex"]` にし、新しいタブで開くエージェントを `defaultAgent` で、ブランチ名を考えるエージェントを `branchAgent` で選びます。保存して起動し直しても、既存のタブと会話の行は、それぞれのエージェントのままです。WSL では、そのディストリのタブが起動するときに Open VSX から Linux 向けの拡張を別に取り、WSL の中でのサインインも別に要ります。[検証の表](codex-verification.md)は、自動テストで確かめた範囲と、実際の拡張で確かめた結果を分けて載せています。

「Worktabs の設定 > 拡張と更新」では、拡張の入手元・版・インポート・更新を扱います。Claude の Open VSX からの更新は、Worktabs が管理します。デスクトップの VS Code と VSIX からインポートした拡張は、ときどき入手元で更新して、インポートし直す必要があります。Worktabs は、これらを Microsoft Marketplace から取得しません（[extensions.md](extensions.md)）。

`permissionMode` が要る理由は [limitations.md](limitations.md) にあります。この設定は Claude Code だけに効きます。Codex の承認とサンドボックスは Codex の別の設定なので、Worktabs は同じ選択肢としては出しません。

「Worktabs の設定 > エージェント > Codex の新しい会話の承認」で、Codex の承認の扱いを Claude とは別に保存できます。この設定は、すべての Worktabs のタブで、見えている新しい空の Codex の入力欄に効きます。起動し直したあとや、タブを開き直したあとも同じです。見えないまま残してあるチャットでは、初期設定を使い切りません。権限の選択メニューが 2 つ以上見えているときは、1 つに見分けられるまで待ちます。入力欄を開いている間に設定を変えたときは、次の新しい会話から効きます。再開した会話は、選んであったモードのままです。Full Access とカスタムのプロファイルもそのまま残します。権限の選択メニューを開くと、初期設定よりそちらが優先します。ふつうの入力や、ほかの場所のクリックでは取り消しません。

実際に効いているモードは、Codex の権限の切り替えに出ます。拡張が古い、その機能を使えない、管理ポリシーで制限されている、権限の選択メニューを見分けられない、のどれかのときは、拡張の今のモード（ふつうは **Ask for approval**）のままです。古い app-server には、対応していない審査の値を渡しません。拡張の更新、インポートし直し、前の版に戻したときを含め、webview が起動し直すと、使っている選択メニューを確かめ直します。ローカルのタブと WSL のタブは、それぞれの環境で使っている拡張と実行環境を使います。

Worktabs は、拡張自身の承認の選択肢を選ぶだけです。Codex 全体の設定を変えたり、別の CLI を入れたり、承認の求めに自分で応じたり、Full Access を選んだりはしません。[自動審査](https://learn.chatgpt.com/docs/sandboxing/auto-review)はサンドボックスを保ったまま、対象になる求めを審査役に回します。拒否されたときやエラーのときは、求めた操作は行われません。

Codex を有効にすると、Worktabs は、各タブの VS Code で Codex のエディタの設定もいくつか管理します。Codex のパネルは Worktabs が開くので、`chatgpt.openOnStartup` を `false` にします。`chatgpt.localeOverride` は VS Code の表示言語にします。英語のときは、この設定を消します。

`chatgpt.runCodexInWindowsSubsystemForLinux` も `false` にします。Windows で動かすか WSL で動かすかは、Worktabs が、Windows のタブを開くか WSL のタブを開くかで決めます。Codex 拡張が Windows のタブを WSL に振り向けることはさせません。

Worktabs は、Codex の `config.toml` を書きません。Codex のモデル、承認のポリシー、サンドボックスのモード、MCP サーバー、パーソナライズ、ログインは、Codex の側にあります。こうして、Claude Code の権限モードと、Codex 自身の承認とサンドボックスのしくみを混ぜないようにしています。

ブランチ名を考えるときは、選んだエージェントの、Worktabs で使っている拡張に付属する実行ファイルを使います。どちらのエージェントでも、`PATH` に別の `codex` や `claude` は要りません。Claude は、有効にしてタブを開くと、Open VSX の拡張が入ります。Codex は、「Worktabs の設定 > 拡張と更新」で、このコンピューター向けの拡張をインポートします。拡張の更新、インポートし直し、前の版に戻したときは、そのあとのブランチ名を考えるときに使う実行ファイルも入れ替わります（[extensions.md](extensions.md)）。

WSL のリポジトリでは、そのリポジトリのディストリの `~/.worktabs/extensions` に入れた Linux 向けの拡張を使います。Codex は、そのディストリでタブを開くと Open VSX から入ります。先に、対応する Linux 向けの Codex 拡張をインポートしても構いません。Claude は、そこで Linux 向けの Open VSX の拡張を使います。WSL でブランチ名を考えるときは、Windows の実行ファイルも、Windows でログインした認証情報も使いません。

worktree の追加のダイアログは、拡張のファイルがないときの直し方と、認証がないか期限が切れているときのサインインのしかたを示します。サインインは、ローカルの Worktabs のタブか、対応する WSL のディストリのタブで、そのエージェントのチャット欄から行います。そのほかの理由で実行に失敗したときは、CLI のエラーメッセージをそのまま出します。起動時と設定の保存時に出す Codex のブランチ名の警告は、ローカルの拡張の実行ファイルを確かめます。ブランチ名を考えるときは、選んだリポジトリの環境を確かめます。

## すべてのタブの VS Code の設定

Worktabs で「Worktabs の設定 > VS Code」を開きます。この設定は、WSL を含むすべてのリポジトリとフォルダに効きます。「保存」をクリックすると、開いているタブに変更を送ります。タブを開き直すと効く変更もあります。選んだものを元に戻すには、「既定値に戻す」をクリックしてから「保存」をクリックします。

メニューバーは、全画面のとき以外は上端に出ます（`classic`）。前の配置にするには「サイドバーのボタン」（`compact`）を選びます。全画面でもメニューを出したままにしたり、必要なときだけ出したり、隠したりもできます。

「カラーテーマ」は「VS Code に従う」から始まります。リポジトリごとに、VS Code のテーマの選択が残ります。「システムの配色に合わせる」を切ると、システムが切り替わっても変えずに、VS Code で 1 つのテーマを使います。

「Carbon」「Fjord」「Paper」を選ぶと、すべてのタブで Worktabs のテーマを使います。「外観」は、システムに合わせるか、ダークかライトの版のままにできます。Worktabs は、それとは別の「システムの配色に合わせる」の切り替えも覚えます。前のテーマに戻すには、「VS Code に従う」を選んで保存します。設定していなかった項目も元どおりになります。「キャンセル」は下書きを捨てます。「既定値に戻す」は、下書きの中の明るさの 2 つの選択を、どちらも元に戻します。

補助拡張の準備ができていれば、保存した変更はすぐに効きます。タブがまだ起動中だったとき、制限モードのとき、補助拡張がなかったときは、タブを開き直します。休止中のタブは、再開するときに反映します。元に戻すのに失敗したときは、次の起動のために元の選択を残します。

「エージェントの起動ボタン」の既定は「非表示（推奨）」です。エディタの上の、Claude Code と Codex の起動ボタンを隠します。Markdown のプレビュー、エディタの分割、差分の操作、ショートカット、右のチャット欄はそのまま使えます。「表示」にすると、Worktabs が隠したボタンが戻ります。メニューを個別に変えたものは、そのまま効きます。

新しい版にすると、前の「エディタの操作ボタン → 非表示」の選択は、ツールバーをタブバーに戻し、2 つの起動ボタンだけを隠します。はっきり「タイトルバー」を選んでいたときは、そのままです。Worktabs は、「表示」を `config.json` の `editorSettings.agentLaunchButtons` に `"show"` として保存します。開いているワークベンチには、保存したときに選択を送ります。新しいタブと休止中のタブは、読み込むときに当てはめます。

Worktabs は、タブが起動するたびにこれらの設定を当てはめます。起動したときに何を開くかなど、ほかの設定はリポジトリごとのままです。プロジェクトの `.vscode/settings.json` には手を付けません。

| VS Code の設定 | Worktabs の既定 |
|---|---|
| `window.menuBarVisibility` | `"classic"` |
| `worktabs.colorTheme` | `"vscode"`（`"Carbon"`・`"Fjord"`・`"Paper"` も使える） |
| `worktabs.colorScheme` | `"system"`（`"dark"`・`"light"` も使える） |
| `window.autoDetectColorScheme` | VS Code に従うときは `true`。Worktabs のテーマでは、そのテーマの外観の選択を使う |
| `workbench.editor.editorActionsLocation` | `"default"` |

Worktabs は、新しいリポジトリで `security.workspace.trust.enabled` を `false` にするのをやめました。今ある値はそのまま残します。これがオフのリポジトリでワークスペースの信頼を有効にするには、VS Code のユーザー設定でオンにします。

## データフォルダ

データフォルダは、Windows では `%APPDATA%\Worktabs`、macOS では `~/Library/Application Support/Worktabs` です。`npm run try` では `%LOCALAPPDATA%\Worktabs-try`、環境変数 `WORKTABS_DATA_DIR` があればそのフォルダです。主な中身は次のとおりです。

| 場所 | 中身 |
|---|---|
| `local-mcp.json` | なくてもよい、[ローカル MCP のアクセスの許可](local-mcp.md)。「設定 > ローカル MCP」が書く。ないときは無効 |
| `tabs.json` | 開いていたタブとそのポート（`tabs`）、閉じたタブのポート（`ports`。フォルダごと）、リポジトリごとの最後にタブを開いていた時刻（`repoUsed`）、リポジトリごとの primary の右のチャット欄の幅（`chatWidths`。ピクセル）。ポートを覚えておく理由と、忘れるときは [architecture.md](architecture.md#code-server)、チャット欄の幅は [architecture.md](architecture.md#右のチャット欄の幅) |
| `window.json` | ウィンドウの大きさ・位置・最大化と、ドラッグで変えたサイドバーの幅 |
| `repos.json` | 最後に読んだリポジトリの一覧（`repos`）、読んだ worktree の一覧（`worktrees`）、リポジトリごとのリモート（`remotes`。プロバイダー・GitHub の URL・そのホストでの owner・URL でクローンしたものを見分けるキー（`<ホスト>/<パス>`）・公開範囲と、名前を変えた・owner を移したリポジトリの今の URL）、gh がサインインしているアカウントと、その org のリポジトリ（`owned`。このうちクローンしていないものを出す）。次の起動で、まずこれを出す |
| `theme.json` | 最後に合わせた VS Code のテーマの色 |
| `usage.json` | 最後に受け取った Claude の使用量（枠と、月の利用上限） |
| `code-server\` | 自動で取得した code-server（今の版と、ひとつ前の版） |
| `extensions\` | 全タブで共有する拡張 |
| `extension-imports\` | インポートした拡張のスナップショット、その SHA-256 ハッシュ、プラットフォームごとの入手元の記録、元に戻すための 1 つ前のスナップショット |
| `instances\<タブID>\` | タブごとの code-server の `user-data-dir`。git のリポジトリのタブでは、`User\` の設定を下の `repos\` と同じ内容にそろえる |
| `repos\<リポジトリID>\` | リポジトリごとに、その worktree のタブで共有する VS Code の設定（`settings.json`・`keybindings.json`・`tasks.json`・`mcp.json`・`snippets\`・`prompts\`）。`repo.json` に、リポジトリのパスと、共有に加わったタブを書く。worktree を削除しても残る（[architecture.md](architecture.md#vs-code-の設定の共有)）。`harness.json` に、そのリポジトリの Claude Code と Codex のセッションが使ったものを、直近 30 日の日ごとに書く（`harnessRecord`。[architecture.md](architecture.md#ハーネスの記録)） |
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
