# SSH でリポジトリを開く

[English](../ssh.md) | **日本語**

Worktabs は、OpenSSH で Linux の上でタブを動かせます。ホストは、この PC の WSL のディストリ、別の PC の WSL、Linux サーバーのどれでもかまいません。エディター・ターミナル・Git・拡張・エージェントの CLI は、そのホストで動きます。リポジトリの行には、SSH の別名が出ます。

## ホストを用意する

信頼できるホストを使います。code-server が対応する x64 か arm64 の Linux 環境、POSIX 互換のログインシェル、Git、tar が要ります。SSH サーバーは、Unix ソケットへのローカル転送を許す必要があります（`AllowStreamLocalForwarding local` か `yes`）。`AllowTcpForwarding` が `no` か `remote` のとき、または `DisableForwarding` が `yes` のときも、OpenSSH はこの転送を断ります。対話しないシェルの起動では、何も出力しないようにします。Worktabs は、このコンピューターの OpenSSH クライアントを使います。

この PC の WSL なら、[この PC の WSL につなぐ](#この-pc-の-wsl-につなぐ) から始めます。ポートで待ち受けるサーバーは、動いていて、つながる状態である必要があります。サーバーが動き続けるなら、ターミナルのウィンドウは閉じてかまいません。WSL をシャットダウンすると、接続は止まります。別の PC なら、その PC の Linux のシェルに届く SSH のアドレスを使います。Windows のシェルにつながる接続では動きません。

Worktabs を動かすコンピューターの `~/.ssh/config` に、接続先ごとに別の別名を付けます。例の名前・アドレス・ポート・ユーザーは、自分のものに置き換えます。最初の例は、ローカルのディストリがすでにポート 2222 で SSH を受け付けている前提です。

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

別名は、英字か数字で始め、英字・数字・ピリオド・アンダースコア・ハイフンだけを使います。Worktabs は小文字の別名を使います。これらの項目には、対話するコマンドや、ほかの転送の設定を入れないでください。

まずターミナルで接続し、ホストの鍵をホストの管理者に確かめます。`ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes wsl-here uname -s` が、何も聞かずに `Linux` と出すことを確かめます。使う別名ごとに繰り返します。Worktabs には、既知のホストの鍵と、対話しない認証（SSH エージェントにある鍵など）が要ります。パスワードは聞かず、エージェントも転送しません。

## この PC の WSL につなぐ

Windows がすでに SSH でディストリにつなげるかどうかで、手順を選びます。Windows のコマンドは PowerShell で実行します。PowerShell は Worktabs と同じ OpenSSH クライアントを使います。どちらの手順も、最後は上と同じ別名の確認と、[リポジトリを追加する](#リポジトリを追加する) の共通の手順で終わります。

### Windows がすでにつなげるとき

すでにある別名で `ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes <別名> uname -s` が `Linux` と出すなら、その別名を使います。下の専用のサーバー・鍵・`launch` スクリプト・`ProxyCommand` は飛ばしてかまいません。`ssh -p 2222 dev@127.0.0.1` のようなアドレスでつないでいるなら、上の例の `wsl-here` のような別名を付けます。`127.0.0.1` と、サーバーが実際に待ち受けるポートを使います。ディストリの中で `ss -ltn` を実行すると、待ち受けているポートが出ます。

サーバーが、[ホストを用意する](#ホストを用意する) で書いた転送を許しているかを確かめます。システムのサーバーなら、ディストリの中で `sudo sshd -T | grep -Ei 'forwarding'` を実行すると、実際の値が出ます。

### SSH サーバーが待ち受けていないとき

この方法には、Windows の管理者権限も、待ち受けるポートも、サービスも要りません。WSL の中では、`sudo` なしで自分のユーザーとして動きます。OpenSSH は接続ごとに、`ProxyCommand` として `wsl.exe` を実行します。これが WSL のユーザーで専用の `sshd -i` を起動し、標準入出力でやり取りして、接続が終わると終了します。専用のホストの鍵と `authorized_keys` を使い、すでにある SSH のファイルには触れません。コマンドは Ubuntu 24.04 向けです。`Ubuntu-24.04` は `wsl.exe -l -v` で出る名前に、`dev` は WSL のユーザー名（`whoami`）に置き換えます。

1. ディストリの中で、OpenSSH サーバーをインストールせずに `~/.worktabs-sshd` にダウンロードして展開し、ホストの鍵を作ります。`apt-get` がパッケージを見つけられないときは、パッケージの一覧が古くなっています。`sudo apt update` で一覧を更新するのが、root が要る唯一の手順です。

   ```sh
   mkdir -m 700 ~/.worktabs-sshd && cd ~/.worktabs-sshd
   apt-get download openssh-server libwrap0
   for f in ./*.deb; do dpkg-deb -x "$f" root; done
   ssh-keygen -q -t ed25519 -N '' -f host_ed25519_key
   ```

2. そのまま `~/.worktabs-sshd` で、サーバーの設定と、展開したライブラリを見つける `launch` スクリプトを作ります。`LD_LIBRARY_PATH=$(echo root/usr/lib/*-linux-gnu) ldd root/usr/sbin/sshd | grep 'not found'` は何も出さないはずです。ライブラリが出たら、そのパッケージも同じようにダウンロードして展開します。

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

3. Windows で、この接続用の鍵を作ります。パスフレーズを聞かれたら Enter を押します。パスフレーズを付けるなら、鍵を OpenSSH のエージェントに追加します。

   ```powershell
   New-Item -ItemType Directory -Force "$env:USERPROFILE\.ssh" | Out-Null
   ssh-keygen -t ed25519 -f "$env:USERPROFILE\.ssh\worktabs_wsl"
   ```

4. ディストリの中で、その鍵を許可します。`<you>` は Windows のユーザーフォルダの名前に置き換えます。

   ```sh
   cp /mnt/c/Users/<you>/.ssh/worktabs_wsl.pub ~/.worktabs-sshd/authorized_keys
   chmod 600 ~/.worktabs-sshd/authorized_keys
   ```

5. Windows の `~/.ssh/config` に別名を追加します。OpenSSH はネットワークの接続を開かないので、`HostName` と `Port` はありません。`wsl.exe` はディストリの既定のユーザーで動くので、`User` はそのユーザーにします。この方法で起動したサーバーは、ほかのユーザーではログインできません。

   ```sshconfig
   Host wsl-here
       User dev
       IdentityFile ~/.ssh/worktabs_wsl
       IdentitiesOnly yes
       ProxyCommand wsl.exe -d Ubuntu-24.04 --exec /home/dev/.worktabs-sshd/launch
   ```

6. `ssh wsl-here uname -s` を一度実行します。ホストの鍵を受け入れる前に、そのフィンガープリントを、ディストリの中の `ssh-keygen -lf ~/.worktabs-sshd/host_ed25519_key.pub` と比べます。そのあと、[ホストを用意する](#ホストを用意する) の対話しない確認を実行します。

Worktabs は、接続するときにディストリを起動します。接続ごとに専用のサーバーが動き、接続が閉じると終了します。

ディストリにすでに OpenSSH サーバーがインストールされていて（`/usr/sbin/sshd` がある）、何も待ち受けていないなら、別のコピーを展開せずにそれを使います。手順 1 と 2 からは、`mkdir`・`ssh-keygen`・`sshd_config` のコマンドだけを実行します。システムのホストの鍵は root しか読めないので、サーバーには専用のホストの鍵が要ります。そのあと、`ProxyCommand` をインストールされたサーバーに向けます。

```sshconfig
    ProxyCommand wsl.exe -d Ubuntu-24.04 --exec /usr/sbin/sshd -i -f /home/dev/.worktabs-sshd/sshd_config
```

WSL のすでにある `~/.ssh/authorized_keys` を使うなら、`AuthorizedKeysFile` の行を消します。そのファイルがすでに Windows の鍵を許可しているなら、手順 3 と 4 を飛ばし、`IdentityFile` をその鍵にします。`Port` は追加しないでください。`sshd -i` ではサーバーは標準入出力を使うので、`Port` を設定しただけでは待ち受けません。

この設定を元に戻すには、`~/.ssh/config` から `Host wsl-here` の項目を消し、Windows で `ssh-keygen -R wsl-here` を実行します。これは `known_hosts` からそのホストの鍵だけを消し、前のファイルを `known_hosts.old` として残します。Windows の `.ssh` フォルダから `worktabs_wsl` と `worktabs_wsl.pub` を消します。ディストリの中では `rm -rf ~/.worktabs-sshd` を実行します。Worktabs は、その別名のエディターのファイルを `~/.worktabs/ssh/wsl-here` に置いています。もう要らなければ、設定ファイルからリポジトリを消したあとで、そのフォルダを消します。どちらの `.ssh` フォルダのほかのファイルも、そのまま残ります。

## リポジトリを追加する

「Worktabs の設定」→「設定ファイルを開く」を選びます。必要な項目を[設定ファイル](config.md#設定ファイル)に足します。残したい項目は消さないでください。Worktabs を再起動します。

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

- Git のリポジトリごとに、Linux の絶対パスを書きます。空白はそのまま書きます。ユーザー・ポート・鍵の場所は、OpenSSH の設定に書いておきます。
- ホストの ghq のルートの下にあるリポジトリをすべて一覧に出すには、「設定 > リポジトリの場所」の「SSH ホスト」でそのホストにチェックを入れるか（[usage.md](usage.md#読み先を選ぶ)）、`repoSources` に `"ssh:build-linux"` のような読み込み元を足します。このページは、`~/.ssh/config` のワイルドカードのない `Host` の項目を、`Include` もたどって出します。Worktabs は毎回、SSH で `sh` のスクリプトを 1 つ渡します。そのホストに ghq がインストールされていれば `ghq list --full-path` を実行します。なければ、Windows と同じように（[usage.md](usage.md#リポジトリ)）、そのホストの ghq のルート（`GHQ_ROOT`、なければすべての `ghq.root`、なければ `~/ghq`。それに `ghq.<url>.root` のフォルダ）の下からリポジトリを探します。ホストには何もインストールせず、何も書きません。要るのは `sh`・`find`・`git` だけです。`repos` に直接書いた項目は、ghq がなくても、スキャンしなくても使えます。
- 例はローカルの ghq を残し、WSL のディストリは直接読みません。SSH だけにするなら、`repoSources` を `[]` にするか、SSH の読み込み元だけを書きます。それでもサイドバーは、インストールされた WSL のディストリごとに、スキャンするかを聞くことがあります（[wsl.md](wsl.md#開き方)）。外しておくには「スキャンしない」を選びます。WSL を直接開かないようにしたいなら、再起動する前に、WSL を直接開いているタブを閉じ、`repos` から WSL を直接指すパスを消します。両方のつなぎ方を使うなら、`"wsl:<ディストリ名>"` も書きます。
- 信頼できるホストだけを設定します。Worktabs は、起動・タブの復元・リポジトリ一覧の更新のときに接続することがあります。ホストの Git の認証情報と GitHub CLI のサインインを使います。Claude Code や Codex は、使うホストでサインインします。

## 開く・つなぎ直す

リポジトリを展開して、worktree を選びます。初めて使うとき、Worktabs は SSH で、Linux 版の code-server・ヘルパー・選んだ拡張を転送します。数分かかることがあります。インストールしたものとタブの設定は、ホストの `~/.worktabs/ssh/<別名>` に置きます。接続のとき、Worktabs はこのフォルダを自分だけが読めるようにし、すでにあるタブの設定からグループとほかのユーザーの権限を外します。タブはそれぞれ、クライアントのループバックのポートを、ホストの専用の Unix ソケットに転送します。Worktabs は、タブを開く前に、サインインしたエディターのページを確かめます。共有のドライブや、公開した code-server の待ち受けは要りません。

接続が切れたら、つながる状態に戻してから、タブのメニューで「再起動」を選びます。接続が切れると、ターミナルやエージェントのプロセスが終わることがあります。ghq での探索をやり直すには、リポジトリ一覧を更新します。

## 今の制限

- SSH のホストとすでにあるリポジトリは、設定ファイルで追加します。新しいリポジトリをホストにクローンするには、そこで Git を使い、そのパスを追加するか、ghq を読み直します。
- エクスプローラーや Finder では、リモートのパスは開けません。リモートのターミナルには「Linux のパスをコピー」を使います。
- ハーネスは、リモートの指示ファイルを読まず、SSH ではビューアー（visualizer）を起動しません。開発サーバーのポートは、必要なら別に転送します。
- ほかの Worktabs のリポジトリ一覧と同じく、1 つのホストで大文字と小文字だけが違うパスは避けてください。
