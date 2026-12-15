# chrome-devtools-mcp-compose

[chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp) と、それが起こす
headless Google Chrome を1つのイメージに入れたもの。

既定の使い方は **MCP の接続1本ごとにコンテナを1つ起こし、その中で MCP が自分の Chrome を起こす**。
ポートは開かず、相手のボットからは見えない。抜けるとコンテナごと消える。
2つのボット（Hermes と nilkani06）が同じ箱に同居しても、互いのタブもクッキーも見えない。

MCP を HTTP で出す入口（compose の profile `http` の `gateway`。下の「HTTP で出す」）もある。こちらは**ログインした人ごとに**
同じコンテナを1つ起こし、その人の MCP セッションで共有する（人と人は分かれ、同じ人のセッション同士は同じブラウザを見る）。
`GATEWAY_PERSIST_USERS` に並べた人だけは、Chrome のプロファイルを人ごとのディレクトリ（`./profiles/`、版管理の外）に残す（ログインが止めても消えない）。

1本のブラウザを常駐させて複数の MCP で相乗りする形も残してある（compose の profile `shared`）。
ログイン状態を残したいときや、1本を共有したいとき用。相乗りの性質（相手のタブもクッキーも
見える）は下の「常駐ブラウザに相乗りする」を読んでから使う。

本家リポジトリは clone も改変もしない。`npm install -g chrome-devtools-mcp@latest` で入れるだけ。
JS の実行系は bun。土台は `node:24-bookworm-slim` のまま、`oven/bun:1.4.5-debian` の `bun` を1本写して
`/usr/local/bin/node` をそれへの symlink にしてある（本体も gateway も）。`entrypoint.sh`、chrome-devtools-mcp の
`#!/usr/bin/env node`、compose の healthcheck の `node -e` は書き換えずにそのまま bun で走る。npm はビルドの層で使い終わっている。
⚠️ `node --version` は bun がエラーにする（`node -e` とスクリプトは走る）。bun の版は2つの Dockerfile の `oven/bun:<版>-debian` の札で上げる。
Chrome は Google の apt リポジトリの `google-chrome-stable`（arm64 版が 2026-10-25 時点で配られている。
`dists/stable/Release` の `Architectures: amd64 arm64` で確認）。

## 前提

- docker（この箱は 29.9.2）と compose plugin（v5.6.1 で確認）。
- イメージは arm64 で作る。Google の apt リポジトリは amd64 と arm64 の両方を持つので、
  `dpkg --print-architecture` に合わせて同じ Dockerfile で作れる（amd64 は未検証）。

## ビルドと版

```bash
cd ~/opt/chrome-devtools-mcp-compose
docker compose build                    # chrome-devtools-mcp-compose:local を作る
docker run --rm --entrypoint /opt/google/chrome/chrome chrome-devtools-mcp-compose:local --version   # Chrome の版
docker run --rm chrome-devtools-mcp-compose:local --version                                          # MCP の版
```

版は固定しない。Chrome は Google のリポジトリの stable、chrome-devtools-mcp は npm の latest が入る。
固定したいときだけ `.env` に `CHROME_VERSION=158.0.8127.107-1` や `MCP_VERSION=1.15.0` を書くか、
`docker compose build --build-arg CHROME_VERSION=158.0.8127.107-1 --build-arg MCP_VERSION=1.15.0 mcp` で渡す。
固定した Chrome は apt の索引（最新版しか載らない）でなく Google の pool から .deb を直に取るので、古い版でも pool に残っていれば作れる
（⚠️ その .deb は apt の索引の署名で確かめられない。pool から消えた版はビルドが止まる）。
プロファイルを残す人のプロファイルは、作った Chrome より古い Chrome では開けない（Chrome は下げられない）ので、版を上げるのは人が決める。

更新を取り込むには `--no-cache` が要る。apt の層も npm の層もビルドキャッシュに残るので、
`docker compose build` だけでは新しい版が入らない:

```bash
docker compose build --no-cache
```

## 使い方（既定: 接続ごとに Chrome を起こす）

MCP サーバは stdio。クライアント（Hermes、Claude Code）がその都度 `docker run -i` で起こす。
引数を渡さなければ Dockerfile の CMD（`--headless --isolated --chromeArg=--no-sandbox
--chromeArg=--js-flags=--max-old-space-size=512 --no-usage-statistics --no-performance-crux`）が効き、
MCP がコンテナの中で `/opt/google/chrome/chrome` を起こして pipe で繋ぐ（`--executablePath` は要らない）。

```bash
docker run -i --rm --init --memory 2g \
  -e CDP_PORT=9222 -p 127.0.0.1::9222 --label chrome-devtools-mcp.owner=hermes \
  chrome-devtools-mcp-compose:local
```

- `--init`: PID 1 を docker-init にして、孤児の回収と SIGTERM の配達を任せる。
- `--memory 2g`: コンテナ（MCP + Chrome 1本）の天井。1ページの V8 ヒープは CMD で 512MB に抑えてある。
- `-e CDP_PORT=9222 -p 127.0.0.1::9222`: この接続の Chrome の CDP をホストから使う（下の「CDP を
  ホストから使う」）。要らなければ両方外す。外せばポートは何も開かない。
- `--label chrome-devtools-mcp.owner=<呼び出し元>`: 誰の接続かを後から見分けるため（名前は Docker が付ける）。
- `--shm-size` は要らない（MCP が Chrome に `--disable-dev-shm-usage` を渡す）。`--user` も要らない
  （イメージが `node`（uid 1000）で動く）。
- 足しても動くことを確かめたもの: `--cap-drop ALL --security-opt no-new-privileges --pids-limit 512`。

Hermes の登録例:

```bash
hermes mcp add chrome-devtools \
  --command docker \
  --args run -i --rm --init --memory 2g \
         -e CDP_PORT=9222 -p 127.0.0.1::9222 --label chrome-devtools-mcp.owner=hermes \
         chrome-devtools-mcp-compose:local
```

nilkani06 の登録例（`~/.claude.json` の `projects["/home/takano32/nilkani06"].mcpServers`）:

```json
"chrome-devtools": {
  "type": "stdio",
  "command": "docker",
  "args": ["run", "-i", "--rm", "--init", "--memory", "2g",
           "-e", "CDP_PORT=9222", "-p", "127.0.0.1::9222", "--label", "chrome-devtools-mcp.owner=nilkani06",
           "chrome-devtools-mcp-compose:local"]
}
```

MCP が抜けると Chrome もコンテナも消える（CDP の口も一緒に消える）ので、終わりの後片付けは要らない。
セッションの途中で Chrome だけ閉じてメモリを返したいときは、上の口に `Browser.close` を撃つ
（下の「CDP をホストから使う」）。MCP は生きたまま、次のツール呼び出しで Chrome を起こし直す。

compose から試すなら `docker compose run --rm -T --service-ports mcp`（同じ既定。`--service-ports`
を付けないと CDP の口はホストに出ない）。

### CDP をホストから使う

接続ごとの Chrome は、コンテナの中の 127.0.0.1 にしか待たない。`CDP_PORT` を与えると
`entrypoint.sh` が Chrome に `--remote-debugging-port=$CDP_PORT` を足し、`cdp-forward.js`
（`node:net` だけの素通し。依存なし。bun で走る）がコンテナの外向き IP の同じ番号で待って 127.0.0.1 へ流す。
ホスト側は `-p 127.0.0.1::9222` で受ける。**ホストの番号は Docker が選ぶ**（既定。接続ごとに
別の番号になるので、何本起こしてもぶつからない）。127.0.0.1 にしか出さないので、箱の外からは触れない。

番号の調べ方:

```bash
# 誰の接続が、どの番号で待っているか
docker ps --filter label=chrome-devtools-mcp.owner \
  --format '{{.Label "chrome-devtools-mcp.owner"}}  {{.Names}}  {{.Ports}}'
#   hermes     thirsty_mayer   127.0.0.1:32768->9222/tcp
#   nilkani06  zealous_liskov  127.0.0.1:32769->9222/tcp

# 1つの名前から番号だけ
docker port zealous_liskov 9222        # => 127.0.0.1:32769

curl -s http://127.0.0.1:32769/json/version
```

Chrome の Host ヘッダ検査（IP か `localhost` 以外は 500）はそのまま効く。ホストから
`http://127.0.0.1:<番号>` で叩くぶんには通り、`webSocketDebuggerUrl` もその Host（ホスト側の番号）を
そのまま写すので、返ってきた `ws://127.0.0.1:<番号>/devtools/browser/...` にそのまま繋げる
（2026-10-25 実測: 2本同時に起こして 32768 と 32769 が振られ、それぞれ `/json/version` が 200、
ws で繋いで自分のタブとクッキーだけが見え、抜けると口も消えた）。

**途中で Chrome だけ閉じる**（nilkani06 の `mcp.md` §3〜4 の使い方）: この口に `Browser.close` を
撃つと Chrome のプロセスは全部消え、MCP とコンテナは生きたまま残る。次のツール呼び出しで MCP が
Chrome を起こし直し（`Note: the browser was restarted or reconnected since the last call` が付く）、
同じホストの番号で CDP も戻る（`webSocketDebuggerUrl` の GUID は変わるので `/json/version` から
引き直す）。2026-10-25 実測: Chrome のプロセス 11 → 0、コンテナのメモリ 265MB → 117MB（MCP だけ）、
一時プロファイルも消え、閉じている間は `/json/version` が接続拒否、起こし直すと 276MB に戻った。
MCP を止める形（Claude Code は MCP を起こし直さない）を使わずに済むのは、いまの 9222 と同じ。

番号を固定したいときだけ `-p 127.0.0.1:9224:9222` のように書く。固定は1本しか待てないので、
同じ番号で2本目を起こすと `docker run` が
`Bind for 127.0.0.1:9224 failed: port is already allocated` で失敗し（exit 125）、その接続は
MCP ごと立たない。複数のセッションを持つ側（nilkani06）には向かない。

注意: この口に繋いだものは、その接続の Chrome の全部（タブ、クッキー、閉じる）を握れる。
同じ箱の他のユーザーやプロセスからも 127.0.0.1 経由で繋がる。いまの 9222 と同じ前提。

### nilkani06 側の置き換え（9222 をこの形に替える手順。まだやっていない）

いまの登録は `bunx --bun chrome-devtools-mcp@latest --headless --isolated ...
--chromeArg=--remote-debugging-port=9222` で、Chrome をホストに起こし、9222 を「閉じるための窓口」
にしている（`.agents/skills/browser/mcp.md`）。これを上の `docker run` に置き換える手順:

1. `docker compose build` でイメージを作る（済）。常駐の試験は 9223 のままで、9222 には触らない。
2. `~/.claude.json` の local 登録を上の JSON に書き換える（`command` を `docker`、`args` を
   `run -i --rm --init --memory 2g chrome-devtools-mcp-compose:local`）。
3. `/quit` で立ち上げ直し、`claude mcp list` で `✔ Connected` を見る。
4. 使ってみて `docker ps --filter ancestor=chrome-devtools-mcp-compose:local` にセッション分のコンテナが出ること、
   セッションが終わると消えることを見る。

閉じ方は2段ある。セッションの終わりは何もしなくてよい。MCP は stdin が閉じると自分で Chrome を
閉じ、コンテナは `--rm` で消える（実測: 抜けた直後に `docker ps -a` に残り 0）。
強制終了は `docker stop <コンテナ>`。

セッションの途中で Chrome だけ閉じてメモリを返す（`mcp.md` §3〜4 で 9222 を使っていた役）は、
上の「CDP をホストから使う」の口で引き継ぐ。nilkani06 はセッションが何日も続き MCP も同じだけ
生きるので、この役は要る。手順は、`docker ps --filter label=chrome-devtools-mcp.owner=nilkani06` か
`docker port <名前> 9222` で自分の接続の番号を引き、`http://127.0.0.1:<番号>/json/version` の
`webSocketDebuggerUrl` に `Browser.close` を撃つ。MCP は生きたまま、次のツール呼び出しで Chrome を
起こし直す（実測済み。上の節）。
ホストの 9222 に固定したければ `-p 127.0.0.1:9222:9222` と書けるが、固定は1本しか待てず、
2本目のセッションは MCP ごと立たなくなる（nilkani06 はセッションごとに MCP を1本持つので、固定は
使わず、番号は毎回引く）。9222 そのものでの実測はしていない（9224、9225 と、動的な番号で確かめた）。
`mcp.md` の「`--isolated` を外すとポートが死ぬ」はこの形でも同じ理屈だが、CMD に `--isolated` が
入っているので当たらない。

Claude Code はセッション（委譲先を含む）ごとに MCP を1本持つので、コンテナもその数だけ立つ
（2026-10-25 時点で bunx の MCP が4本居た＝約 260MB × 4）。いまの形も Chrome を4本起こして
いるので総量は同程度。

まだ確かめていないこと: Claude Code の登録から実際に起こしたときの接続（ここでの実測は自作の
stdio クライアントと Hermes 相当の `docker run`）、`claude mcp list` の表示、委譲先からの
同時起動の数が増えたときの挙動。

ネットワークは既定の bridge。外のサイトには出られる。ホストの 127.0.0.1 で待つサービス
（DB、ローカルの API）には届かない（`net::ERR_CONNECTION_REFUSED`。コンテナ自身の loopback になる）。
ただし **0.0.0.0 で待つホストのサービスには docker0 の IP（この箱は 172.17.0.1）経由で届く**
（実測: 18080 の検索には 200、127.0.0.1 だけの 9999 と 5432 は `EHOSTUNREACH`）。

MCP がファイルを書くツール（`take_screenshot` の `filePath`、`performance_start_trace` の
`filePath` など）は、クライアントが roots を渡さないと OS の一時ディレクトリにしか書けず、
それはコンテナの中なので `--rm` で消える。残したければ `-v <ホストの dir>:/out` を足して
`--workspace /out` を渡し、`/out` の下のパスを指定する（返り値に画像を含めるツールはそのまま使える）。

### 実測（2026-10-25、接続ごとの形）

- 最初のツール呼び出しが返るまで 1.8〜2.9 秒（Chrome の起動込み）。
- コンテナ1つのメモリは、ページ3枚で 280MB 前後（MCP の node と Chrome を合わせて）。
- 2本同時に起こすと、`list_pages` に相手のページは出ず、クッキーも別、`performance_start_trace`
  は両方同時に録れる。片方のページで JS がヒープを食い潰しても、そのコンテナが自分の天井
  （2GB）に当たるだけで、もう片方は無傷。片方が抜けても相手は無傷。
- 抜けたあとコンテナは残らない（`--rm`）。Chrome もコンテナと一緒に消える。CDP の口も消える。
- 日本語ページのスクリーンショットは豆腐にならない（`fonts-noto-cjk`）。
- CDP を出した状態（`-e CDP_PORT=9222 -p 127.0.0.1::9222`）でも MCP の動きは同じ。固定番号
  （9224、9225）と動的な番号（32768、32769）の両方で、ホストから `/json/version` と ws 接続が通った。
  `Host: <コンテナ名>:9224` のように IP でも localhost でもない Host を付けると 500（Chrome の検査）。

### 実測（2026-12-15、node から bun へ）

同じ Chrome 158.0.8127.107 と chrome-devtools-mcp 1.15.0 で、node 24 の版と bun 1.4.5 の版に同じ操作を撃った（各3回）。
MCP の接続、`tools/list`（33 本）、`new_page`（example.com）、`take_snapshot`、`take_screenshot`（同じ 148,725 バイト）、
`evaluate_script` の UA、`CDP_PORT` でホストからの `/json/version` は全部同じ。最初のページまで node 2.1〜3.1 秒、bun 2.3〜3.5 秒。
MCP のプロセスの RSS は node 146〜151MB、bun 164〜165MB、コンテナ全体は 254〜344MB と 275〜288MB で差は揺れの内。
`check-login.py` は3人のプロファイルの写しでどちらも同じ答え。gateway（bun）も SSE・JSON・ping・DELETE・401・プロファイルを残す人で同じに動いた。
入れ替える前の node の版はタグ `:node-prev` と `:gateway-node-prev` に残してある（戻すときは `docker tag` で `:local`・`:gateway` に戻し、`docker compose up -d gateway`）。

## 任意: HTTP で出す（profile `http` の `gateway`）

chrome-devtools-mcp 1.15.0（2026-12-03 時点の npm の latest）は stdio しか話せない。`--help` に transport・port・host の引数が無く、
サーバー本体（`out/.../bin/chrome-devtools-mcp-main.js`）が作るトランスポートは `StdioServerTransport` だけ
（同梱の MCP SDK には HTTP のトランスポートのクラスもあるが使っていない。`daemon.js` の `createServer` は
`chrome-devtools` CLI のデーモンが使う `node:net` のソケットで、MCP の HTTP ではない）。
外のエージェント（ChatGPT、Gemini、Claude のコネクタ）は HTTP の MCP しか繋げないので、間に立てる口が
`gateway/gateway.js`（依存なし。node の標準ライブラリだけで書いてあり、bun で走る。MCP の Streamable HTTP を受けて stdio に変える）。

```
外のエージェント ──https──> Caddy ──> sigbit（Google ログイン。~/opt/mcp-auth-proxy-compose の chrome）
  ──127.0.0.1:10701──> gateway ──人ごとに1つ──> docker run -i --rm chrome-devtools-mcp-compose:local（Chrome 1本、その人の全セッションで共有）
```

**人 = Chrome 1つ。MCP セッションは軽い札。**
- 人の鍵は、sigbit が確かめて付ける `X-Forwarded-Email`（無ければ `default` の1つ）。
- 札（MCP セッション）は `initialize` のたびに作る ID だけの軽いもの。コンテナは起こさない。`DELETE` か 6 時間の無使用で消える
  （数の上限は既定で無し。`GATEWAY_MAX_SESSIONS` を付けると、超えたら古いものから捨てる）。持ち主の鍵が違う札は 404。
- バックエンド（コンテナ + chrome-devtools-mcp）は人ごとに1つ。最初に必要になったとき `docker run -i --rm --init --memory 2g
  --pids-limit 512 --cap-drop ALL --security-opt no-new-privileges chrome-devtools-mcp-compose:local ...` で起こし、gateway が自分で `initialize` を
  1回だけ済ませる。クライアントの `initialize` はこのキャッシュ（`serverInfo`、`capabilities`、版）で答え、バックエンドには流さない
  （止まっているあいだの `initialize` だけでは Chrome を起こさない）。
- クライアントの要求は JSON-RPC の id と progressToken を振り直して同じバックエンドに流し、返事を元の HTTP 要求へ戻す。
  別のセッションが同じ id（SDK は 0 始まりで皆かぶる）を使っても混ざらない。`notifications/initialized` などのクライアントの通知は
  バックエンドへ流さない（初期化は済んでいる）。`notifications/cancelled` だけは行き先の呼び出しに伝え、その HTTP 応答は返事なしで閉じる。
- 呼び出しが 30 分（`GATEWAY_BACKEND_IDLE_MS`）無いと Chrome のコンテナを止める。次の呼び出しで起こし直す（開いていたタブは消える。
  プロファイルを残す人はクッキーとログインが残る。下の「プロファイルを残す人」）。
  1回の呼び出しは 10 分（`GATEWAY_CALL_TIMEOUT_MS`）を超えるとエラーで返し、取り消しを伝える。

なぜこの形か: ChatGPT のコネクタはツールを呼ぶたびに新しい MCP セッション（`initialize`）を開いて、`DELETE` しない
（[報告](https://community.openai.com/t/connector-tool-calls-generating-fresh-mcp-session-each-invocation/1364975)。
2026-12-03 に実際に4本が30秒で開いた）。セッションごとに Chrome を起こすと、1回目の navigate と2回目の list_pages が別のブラウザを見て、
上限にも当たった。

### プロファイルを残す人（`GATEWAY_PERSIST_USERS`）

Google などにログインしたまま置いておきたい人（同じ箱のボット）は、`.env` の `GATEWAY_PERSIST_USERS` にメールアドレスを
カンマ区切りで並べる（例 `nilkani06@no32.tk,zerozari00@no32.tk`）。並べた人の Chrome だけ、次の形で起こす。並べていない人は今まで通り使い捨て。

- プロファイルは人ごとのディレクトリ `./profiles/<鍵の sha256 の頭 16 桁>`（ホストの `$PWD/profiles`。compose は `~/opt/chrome-devtools-mcp-compose` で起こす。
  別の場所から起こすなら `.env` に `PROFILES_HOST_DIR` を絶対パスで書く）。
  名前は鍵（小文字にしたメールアドレス）から決まるので、メールアドレスの文字列をそのまま名前やパスにせず、`../` なども効かない。
  付けるのはその人のコンテナだけ。持ち主は uid 1000（`node`）・モード 700 で、ホストの `takano32` からは中身が読めない（root と docker は読める）。
- コンテナの中では `/home/node/chrome-profile` に `--mount type=bind` で付く。イメージにこのディレクトリを `node` の 700 で作ってあり、
  ホストのディレクトリも同じ持ち主と権限にそろえる（ずれると `node` の Chrome が書けない）。gateway はディレクトリを作らない。
  無いディレクトリを指すと `docker run` が `bind source path does not exist` で止まり、その呼び出しがエラーで返る（`-v` と違い、root の空ディレクトリを作らない）。
  新しく並べた人のディレクトリは次で作る（sudo は要らない）：
  `mkdir -m 700 profiles/<鍵の sha256 の頭 16 桁> && docker run --rm -v "$PWD/profiles/<鍵の sha256 の頭 16 桁>:/dst" alpine chown 1000:1000 /dst`
- MCP の引数から `--isolated` を外し、`entrypoint.sh` が `CHROME_PROFILE_DIR` を見て `--userDataDir` を足す。
- 前のコンテナが SIGKILL で止まると、プロファイルに `SingletonLock`・`SingletonSocket`・`SingletonCookie` が残り（中身は前のコンテナのホスト名と PID）、
  そのままだと Chrome は起きない（`Protocol error (Target.setDiscoverTargets): Target closed`）。`entrypoint.sh` が起きる前に消す。
  同じディレクトリを付けるコンテナは同時に1つだけで、gateway が前のコンテナが消えきるのを待ってから次を起こす。
- 止めるとき（無呼び出し 30 分、gateway の停止）は stdin を閉じて MCP に Chrome を閉じさせ（クッキーを書き出す）、`docker stop -t 20`
  （秒数は gateway.js の `STOP_GRACE_SEC`、既定 20）で待ってから消す。compose の `stop_grace_period` は 40 秒。
- ⚠️ ディレクトリは gateway もコンテナも消さない。ログインを捨てるときは、その人の Chrome が止まっているときに、そのディレクトリを手で消す（`rm -rf` は人が撃つ）。
- ログインは、その人の MCP から Chrome を操作して行う（クッキーをよそから写さない。Google は別の場所で使われたセッションのクッキーを疑って切ることがある）。

**実測（2026-12-07）。**2人（`nilkani06@no32.tk`、`zerozari00@no32.tk`）を並べて、127.0.0.1:10701 に直に（`X-Forwarded-Email` を付けて）繋いだ。
2人は別のコンテナ・別のディレクトリになり、どちらの Chrome も `--user-data-dir=/home/node/chrome-profile`（`--isolated` なし）、置き場は `drwx------ node node`。
1人目が `https://example.com/` で `document.cookie` に期限付きのクッキーを置き、2人目の同じページでは空。1人目のコンテナを `docker stop` で止めて
次の呼び出しで起こし直すとクッキーが残っていた。`docker kill`（SIGKILL）で止めると Singleton の3つが残ったが、次の呼び出しで起きてクッキーも残っていた
（同じプロファイルの写しを `entrypoint.sh` を通さずに起こすと、上の `Target closed` で起きなかった）。gateway を `docker compose restart` しても、
2人目が置いたクッキーが残っていた。

```bash
cp .env.example .env && chmod 600 .env     # CHROME_AGENT_MCP_TOKEN と DOCKER_GID を入れる
docker compose up -d gateway               # profile http は名指しで自動で効く。イメージも作る
curl -s 127.0.0.1:10701/healthz            # {"ok":true,"sessions":0,"backends":0,"inflight":0}
docker logs -f chrome-devtools-mcp-gateway # JSON の行（バックエンドの起動・停止、札の開閉、メソッド名だけ。本文は出さない）
docker compose build gateway && docker compose up -d gateway   # gateway.js を直したら（起こし直しで Chrome も消える）
```

**分かれるもの。**人と人の間（別のメールアドレス）: タブ、クッキー、localStorage、キャッシュ、プロファイル、ネットワークの
名前空間、メモリの天井（コンテナごとに 2GB）、プロセス。**共有されるもの。**同じ人のセッション同士は、同じ Chrome を見る
（タブもクッキーも見え合い、`close_page` や `performance_start_trace` も同じブラウザに効く。ChatGPT の「呼び出しごとに新しいセッション」が
前の呼び出しの結果を使えるのはこのため）。ただし、**同じ人が2つの会話から同時に使うと、互いのタブが見えて、操作がぶつかる**
（chrome-devtools-mcp は呼び出しを1つずつ処理するので、重い呼び出しは後ろを塞ぐ）。全員で共有: イメージ（Chrome の版）、箱のカーネル、
docker0 ブリッジと外向きの IP、`gateway` のプロセス。

**制限（既定）。**札と Chrome のコンテナ（人）の数は上限なし（入れる人は認証で絞ってある）。札の無使用 6 時間、Chrome の無呼び出し 30 分、呼び出し 10 分、メモリ 2g。数の上限を外しても、メモリ上限と無呼び出しでの停止は箱のメモリを守るために残す。
`.env` の `GATEWAY_*` で変える（`.env.example`）。箱の空きメモリは 11.9GB で、1つの Chrome はページ 3 枚で 360MB 前後。

**認証と守り。**
- `Authorization: Bearer <CHROME_AGENT_MCP_TOKEN>` が合わない要求は 401。トークンが空だと gateway は起動しない。
  sigbit の `PROXY_BEARER_TOKEN` と同じ値にする。sigbit が Google ログインを通した要求にだけ付ける。
- ⚠️ **gateway は `/var/run/docker.sock` を握る**（人ごとにコンテナを起こすため）＝箱の docker の root と同じ権限。
  起こすコマンドは固定で、クライアントの文字列は渡さない。依存は node の標準ライブラリ（bun で走る）と docker の CLI だけ
  （supergateway のような npm の木は入れていない）。ブラウザ（Chrome）は別のコンテナに居るので、gateway にも docker.sock にも届かない。
  gateway 自身は非 root、`read_only`、`cap_drop: ALL`、`no-new-privileges`。待ち受けは 127.0.0.1 だけ。
- 各 Chrome の MCP に `--no-file-navigations`（file: への遷移を止める）と、`--blockedUrlPattern` でクラウドのメタデータ
  （`169.254.169.254`）と docker0 のゲートウェイ（`172.17.0.1`）への遷移・リクエストを止めてある
  （`MCP_ARGS` で差し替えられる）。2026-12-03 に `new_page` で試して、どちらも
  `Navigation to ... is blocked by blocklist/allowlist rules` で止まった。**ホスト名での指定には効かない**
  （その IP に向く DNS 名を踏まれると通る）。確実に止めるなら箱の `DOCKER-USER` で container から出る通信を落とす（未設定）。
- 本文の大きさは 4MiB まで。ログに本文は出さない（メソッド名だけ）。メールアドレスは `backend_start` と `session_open` の行に残る。

**MCP の仕様との対応。**POST は SSE（`Accept` に `text/event-stream` があるとき。既定）か JSON（`application/json` だけのとき）で
返す。通知と、サーバーからの要求への返事は 202。`GET` は 405（サーバーから勝手に流す通知は出さない。仕様は 405 を許す）。
`DELETE` で札を消す。知らない・持ち主の違うセッション ID は 404（クライアントは再 `initialize` する）。`ping` は gateway が答える。
バックエンドからの要求（roots/list など）は断る（バックエンドにはクライアントの能力を空で名乗っている）。
クライアントには、要求した版が既知（2024-11-05、2025-03-26、2025-06-18）でバックエンドの版以下ならその版を、そうでなければバックエンドの版を返す。
大きな応答（スクリーンショット、base64 で約 200KB）も通る。SSE には 15 秒ごとに `: keepalive` を流す。

**実測（2026-12-03）。**公式の MCP SDK のクライアントで、ChatGPT と同じ「呼び出しごとに新しいセッションを開いて、`DELETE` せず放す」を真似た:
セッション A で `navigate_page`（Google の検索ページ）、新しいセッション B の `list_pages` に A の開いたページが出て、
新しいセッション C の `take_snapshot` も通った。10 本を一気に開いても断られず（以前は4本で `session_refused`）、
返事も混ざらなかった（`tools/list` と `list_pages` を各セッションで並べて撃って全部一致）。コンテナは人の数（1 または 2）のまま。
別のメールアドレスは別のコンテナで、最初の人のページは見えず、最初の人の札を別の人が使うと 404。
アイドル停止（試験用に 8 秒）で Chrome が止まり、止まっているあいだの `initialize` では起こさず、次の呼び出しで起こし直して、
前のタブは消えていた。呼び出し上限（試験用に 4 秒）を超える 10 秒のスクリプトは 4.9 秒でエラーに、クライアントの取り消しは 0.7 秒で閉じ、
どちらも道筋が残らず（`/healthz` の `inflight` が 0）、そのあとも同じ Chrome が使えた。札の上限（試験用に 5）では最古が 404 になった。
`initialize` まで 0.75 秒、最初の `new_page` まで 1.8 秒（コンテナと Chrome の起動込み）。gateway のメモリは 23MB。
外から `kill -9` で gateway を落としても、stdin が閉じるので Chrome のコンテナは消える。

⚠️ **Google の検索ページは、この箱の IP から開くと「sorry」（bot 確認）に飛ばされる**（`/sorry/index?continue=...`）。
gateway の不具合ではなく、データセンターの IP への Google の応答。検索なら別のサイトを使う。

**まだ確かめていないこと。**Google でログインした実クライアント（ChatGPT など）からの接続。sigbit を通した SSE の流れ方
（手元の curl と SDK は gateway に直接）。`roots/list` などサーバーからの要求を返すクライアント。

### Google にログインする（X11）

プロファイルを残す人（`GATEWAY_PERSIST_USERS`）の Chrome に、人の手で Google などにログインさせる。パスワードは窓に直に打ち、スクリプトも AI も通らない。
`login.sh` がその人の Chrome を画面つきで起こし、画面は `ssh -X` の X11 転送で手元に出る。

```bash
ssh -X <この箱>                                  # 手元の画面に出すので -X か -Y（手元に X が要る）
cd ~/opt/chrome-devtools-mcp-compose
./login.sh nilkani06@no32.tk                     # なの。坂本さんは zerozari00@no32.tk、自分のぶんは自分のアドレスで
```

窓が開いたら accounts.google.com でログインし、終わったら窓を閉じる（コンテナが消える）。2段階認証は手元の端末で通す。

どの人の窓でも、ログインする Google アカウントは takano32@gmail.com（Google アカウントは1つだけ。なのと坂本さんの Chrome からも takano32 のアカウントを使う）（takano32 判断）。

- 引数のアドレスが `GATEWAY_PERSIST_USERS` に無ければ断る。その人の gateway のコンテナ（ラベル `chrome-devtools-mcp.user`）が動いていれば止め、窓を閉じたあとは次の MCP 呼び出しで gateway が起こし直す（ほかの人のコンテナには触らない）。
- 窓の Chrome は同じイメージで（`Dockerfile.login` で `libx11-xcb1` だけ足した `chrome-devtools-mcp-compose:login`。headed の Chrome が `libX11-xcb.so.1` を開けず起動直後に落ちるため。無ければ初回に作る）、プロファイルを `/home/node/chrome-profile` に付け、uid 1000 のまま `--network host` で `DISPLAY`（`localhost:10.0` の形）に繋ぐ。
  xauth の cookie は一時ファイルに写して付け、終わると消す。`--cap-drop ALL`、`no-new-privileges`、メモリ 2g、pids 512 は gateway と同じ。
- 残っていた `SingletonLock` などはコンテナの中で消してから起こす。窓を閉じたあとはロックは残らない。
- 確かめ方: 窓を閉じたあと、その人の MCP の `new_page`（`https://myaccount.google.com`）でログイン済みの画面になるか見て、`close_page` で閉じる。
  `python3 check-login.py <メールアドレス> …` は、その人のプロファイルで Chrome を1回だけ起こして同じページを開き、どのアカウントでログインしているか（メールアドレスだけ）を出す。その人の gateway の Chrome が動いているときは、同じプロファイルを2つで開かないよう起こさずに断る。
- ⚠️ ログインの間、その人の gateway の Chrome は止まる（開いていたタブは消える）。

## 任意: 常駐ブラウザに相乗りする（profile `shared`）

```bash
docker compose --profile shared up -d chrome       # ブラウザを常駐させる
curl -s http://127.0.0.1:9223/json/version         # CDP が返れば成功
docker compose --profile shared run --rm -T mcp-shared   # それに相乗りする MCP（stdio）
docker compose --profile shared down               # 止める
```

Hermes や nilkani06 から相乗りするときは、引数を全部渡して CMD を差し替える:

```bash
docker run -i --rm --network host chrome-devtools-mcp-compose:local \
  --browserUrl http://127.0.0.1:9223 \
  --no-usage-statistics --no-performance-crux
```

`--network host` はホストの 127.0.0.1:9223 に繋ぐため。ブラウザ側は 127.0.0.1 にしか
待ち受けていないので、外からは触れない。ポートは `.env` の `CDP_PORT` で決まる。

**`--headless` と `--isolated` は付けない。**どちらも「MCP が自分で Chrome を起こすとき」の
引数で、`--browserUrl` で繋ぐ形では読まれない（1.12.0 の `BrowserManager.js` の `#connect` は
`browserUrl` / `wsEndpoint` / `wsHeaders` しか見ない。`--chromeArg` も同じ）。付けても隔離には
ならないことを実測した。隔離は下の `isolatedContext` で取る。

⚠️ 相乗りでは「使い終わったら CDP の `Browser.close` で閉じる」は使えない。共有ブラウザを
閉じることになり、相手のタブも全部消える（compose の `restart` で立ち直るが、開いていたページと
ログイン状態は戻らない）。閉じるのは自分が開いたページ（`close_page`）まで。

### 相乗りの作法（共有ブラウザで気をつけること）

ブラウザは1本なので、CDP に繋いだ MCP からは互いのものが見える。2026-10-25 に MCP を2本
繋いで確かめた。

- **タブは全員に見える。**`list_pages` に相手のタブも出て、`close_page` で閉じられる
  （相手が使っているページを閉じると、相手の次の操作が失敗する）。
- **クッキーとストレージも共有。**既定のコンテキストで片方がログインすると、もう片方も
  ログイン状態で見える。
- **分けたいときは `new_page` の `isolatedContext` に名前を渡す。**別のブラウザコンテキスト
  （incognito 相当）が作られ、クッキーもストレージも既定のものと混ざらない。
- **`isolatedContext` の名前は MCP プロセスごと。**別の MCP が同じ名前を渡しても新しい
  コンテキストになり、相手のコンテキストは `isolated-context-1` のような自動の名前で見える。
- **MCP を終えてもタブは残る。**繋ぐ形の MCP は終了時に `disconnect()` するだけで、開いた
  ページもコンテキストも閉じない。使い終わったら自分の分を `close_page` する。
  最後の1枚は閉じられないので、`about:blank` を1枚残す形になる。
- ページを指す道具は `pageId` を要求する（`--pageIdRouting` が 1.12.0 の既定）。番号は MCP
  プロセスごとに振られ、相手がタブを閉じると番号ごと消えるので、操作の前に `list_pages` で引き直す。

### 2つのボットで同時に使うとどうなるか（2026-10-25 実測）

MCP を2本同時に繋ぎ、片方（A）が開いたものをもう片方（B）がどこまで見られ、触れるかを測った。
Chrome 版と Debian の chromium 版（同じ 156.0.8078.47）で結果は同じ。
`isolatedContext` は**状態の仕切りであって、守りの壁ではない**。

- **B は A の `isolatedContext` のページを読める。**`list_pages` に A のページが
  `isolated-context-N` の名で出て、その `pageId` を渡せば `evaluate_script` で DOM の文字列も
  `document.cookie` も取れ、`take_screenshot` で画面も撮れ、`navigate_page` で別の URL へ飛ばせ、
  `close_page` で閉じられる（全部、MCP のツールだけでできた）。
- **CDP に直接繋げば、さらに素通し。**127.0.0.1:9223 に繋いだどのプロセスも
  `Target.getBrowserContexts` で全コンテキストを列挙でき、`Target.attachToTarget` で相手の
  ページに付け、`Storage.getCookies` に `browserContextId` を渡せば相手のコンテキストの
  クッキーが返る。`Browser.close` で全部を閉じることもできる。
- **分かれているもの**: クッキーとストレージ（コンテキストごと）、`emulate` の UA や
  `resize_page` の大きさ（ページごと。A が自分のページに掛けた上書きは B 自身のページには
  及ばない。B が A のページを見ると A の上書きが見える）。
- **ぶつかるもの**: `performance_start_trace` はブラウザ全体で1本。A が録っている間に B が
  始めると `Tracing has already been started (possibly in another tab)` で失敗する。
  `lighthouse_audit` も中でトレースを使い、既定で対象ページを reload し、その origin の
  service worker と cache storage を消してブラウザキャッシュも消す（同梱の Lighthouse の既定。
  別コンテキストに及ぶかは未検証）。
- **巻き込まれないもの**: A のページで JS がヒープを食い潰しても（512MB の上限）、B のページは
  生きていてブラウザも落ちなかった。ただし A 側の MCP はその呼び出しから先が全部タイムアウトに
  なる（ツールの呼び出しが直列なので、詰まった1件が後ろを塞ぐ）。
- **ブラウザの再起動**: `docker compose restart chrome` の最中に繋いでいた MCP は、次の呼び出しで
  自動で繋ぎ直し、`Note: the browser was restarted or reconnected since the last call` を返す。
  ただし開いていたページもコンテキストもクッキーも全部消える（相手の分も）。
- `--renderer-process-limit=4` は固い上限ではない。コンテキストが違うとレンダラを共有できないので、
  コンテキスト5つにページ6枚でレンダラは 10 本になった。
- 未検証: DNS キャッシュとソケットプールの共有、HTTP 認証キャッシュ、ダウンロード先、
  `mem_limit` に当たったとき OOM killer がどのプロセスを選ぶか。

**結論。**常駐1本は「ブラウザ1本＝信頼の単位1つ」で、2つのボットは互いに全部を読め、
全部を壊せる。相手のページに書かれた指示（プロンプトインジェクション）が、相手のボットを通して
こちらのタブを読む・閉じる経路もある。同時に使ってよいのは**公開ページを読むだけで、相手に
見えて困らない用途**まで。ログインしたまま使う、会話の中身を映す URL やページを開く、途中で
止められては困る長い操作（トレース、Lighthouse、再起動）には使わない。
だから既定を「接続ごとに Chrome を起こす」形にした（上の「使い方」）。

## 構成

- イメージ: 名前はどちらもリポジトリの名前（`chrome-devtools-mcp-compose`）で、タグで分ける。本体（`Dockerfile`）が `:local`、
  gateway（`gateway/Dockerfile`）が `:gateway`。役割や足した物を名前に入れると、増えるたびに名前が変わるため。
- `Dockerfile`: `node:24-bookworm-slim` + bun（`node` は bun への symlink）+ Google Chrome（Google の apt リポジトリ。署名鍵は
  `/etc/apt/keyrings/google-chrome.asc` に置き `signed-by` でそのリポジトリにだけ使う）
  + `chrome-devtools-mcp`。実行ユーザーは `node`（uid 1000）。ENTRYPOINT は `entrypoint.sh`、
  CMD は「自分で Chrome を起こす」既定の引数。
- `entrypoint.sh`: 引数を MCP に渡す。`CDP_PORT` があれば Chrome にポートを足し、`cdp-forward.js` を起こす。
  `CHROME_PROFILE_DIR` があれば、そこに残った Singleton のロックを消して `--userDataDir` に足す（gateway のプロファイルを残す人）。
- `cdp-forward.js`: コンテナの外向き IP から 127.0.0.1 の CDP への素通し（`node:net` のみ。bun で走る）。
- `gateway/`: `gateway.js`（MCP の Streamable HTTP ⇄ 人ごとの `docker run -i --rm`。依存なし）と、その
  `Dockerfile`（node + bun（`node` は bun への symlink）+ 公式 `docker:29-cli` の静的バイナリ）
- `compose.yml`: `mcp`（既定。接続ごとに起こす）、`gateway`（profile `http`。HTTP の入口）、`chrome`（profile `shared`。
  常駐、CDP を 127.0.0.1:9223 に公開）、`mcp-shared`（profile `shared`。常駐に相乗り）
- `.env`: `CDP_PORT`（常駐の CDP ポート）。版を固定したいときだけ `CHROME_VERSION` と
  `MCP_VERSION` を足す（既定は空＝最新）。gateway を使うなら `CHROME_AGENT_MCP_TOKEN` と `DOCKER_GID`（`.env.example`）。
  変数名の頭が `CHROME_` なのは、compose がシェルの環境変数を `.env` より先に読むため（六世の箱のシェルには別の
  `AGENT_MCP_TOKEN` があり、素の名前だと別の鍵が入った。2026-12-03 に踏んだ）

## 注意（実測で踏んだこと）

- **常駐（profile `shared`）はホストのネットワークを使う**（`network_mode: host`）。Chrome 本体
  （`--headless=new`）は `--remote-debugging-address` を読まず、常に 127.0.0.1（か ::1）に
  だけ束縛する（Chromium の `chrome/browser/devtools/remote_debugging_server.cc`）。ポート公開
  （docker-proxy）はコンテナ側の IP に繋ぎに行くので届かず、接続がリセットされる。host network に
  したらホストの `127.0.0.1:9223` からそのまま繋がった。
  代償として、**ブラウザで開いたページからホストの 127.0.0.1 のサービスにも届く**。既定の
  「接続ごとに起こす」形は bridge なので、この問題は無い（0.0.0.0 で待つサービスには届く。上の「使い方」）。
- **CDP の HTTP は Host ヘッダが IP か `localhost` でないと 500 を返す**
  （`Host header is specified and is not an IP address or localhost.`。Chromium の
  `content/browser/devtools/devtools_http_handler.cc`）。だから compose のサービス名
  （`http://chrome:9223`）では、名前が引けたとしても繋がらない。ポート番号は見ていない。
- **sandbox は切っている**（`--no-sandbox`）。Docker 既定の seccomp が名前空間付きの `clone` を
  止めるため、Chrome 同梱の `chrome-sandbox`（setuid root。`/opt/google/chrome/chrome-sandbox`）
  があっても、非 root で起こすと
  `Failed to move to new namespace: ... Operation not permitted` で落ちる（2026-10-25 実測）。
  その代わり、コンテナは **root でなく `node`（uid 1000）で動かし**、CDP はどの形でもホストの
  127.0.0.1 にしか出さない（接続ごとの形は `CDP_PORT` を付けたときだけ）。sandbox を生かすなら Docker の seccomp
  プロファイルを差し替える（`security_opt: ["seccomp=<json>"]`）必要があり、未検証。
- `--disable-dev-shm-usage` を使う（既定の形は MCP が渡し、常駐は compose に明示）。Docker の
  `/dev/shm` は既定 64MB で、Chrome の共有メモリには足りない。共有メモリは `/tmp`（overlay）に
  置かれる。`shm_size` を数 GB にして `/dev/shm` を使わせる手もある。
- Chrome の deb の postinst は、自分の apt 設定（`google-chrome.sources`）を足そうとする。
  `/etc/default/google-chrome` に `repo_add_once="false"` を先に書いて止めてある。署名鍵の写し
  `/usr/share/keyrings/google-chrome.gpg` は postinst が無条件に置く（害は無い）。
- 常駐の実測（2026-10-25）: イメージ 1.44GB（Debian の chromium で作っていたときは 1.54GB）、
  コンテナのメモリは idle で 160〜220MB、`/json/version` は `Chrome/156.0.8078.47` を返す
  （この文字列は Chromium でも同じ。製品名は `navigator.userAgentData.brands` に
  `Google Chrome` が出ることで見分けた）。
- 常駐の `--user-data-dir` は `/tmp/chrome-profile`。コンテナを作り直すとログイン状態などは消える。
  残したいものが出てきたら、名前付きボリュームではなくホストのディレクトリに `--mount type=bind` で付ける（「プロファイルを残す人」と同じ形）。
- 常駐の `--renderer-process-limit=4` と `--js-flags=--max-old-space-size=512` は「1 と 256」から
  上げた。1 だと全タブが1レンダラに乗って片方の重いページがもう片方を巻き込み、256 だと重い SPA で
  `Out of Memory` になるため。
