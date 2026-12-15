# chrome-devtools-mcp と、それが起こす headless Google Chrome を1つのイメージに入れる。
# 既定の使い方は「MCP の接続1本ごとにコンテナを1つ起こし、その中で MCP が自分の Chrome を起こす」。
# 常駐ブラウザに相乗りする形は compose の profile "shared"（任意）。
# Chrome は Google の apt リポジトリから入れる。arm64 の google-chrome-stable も配られている
# （2026-10-25 に dists/stable/Release の Architectures: amd64 arm64 を確認）。
FROM node:24-bookworm-slim

# ビルド中だけ対話を切る（ENV だと実行時の環境にも残るので ARG にする）
ARG DEBIAN_FRONTEND=noninteractive

# Google の Linux パッケージ署名鍵（ASCII armored）。signed-by でこのリポジトリにだけ使わせる。
# bookworm の apt（2.6）は armored の鍵をそのまま読めるので gnupg は要らない。
ADD --chmod=644 https://dl.google.com/linux/linux_signing_key.pub /etc/apt/keyrings/google-chrome.asc

# Chrome の版。空なら apt の最新（Google のリポジトリにある stable）。固定したいときは
# compose / .env の CHROME_VERSION に `158.0.8127.107-1` の形で渡す。
# 固定した版は apt の索引（最新版しか載らない）でなく、Google の pool から .deb を https で直に取る
# （古い版も pool に残っている。2026-12-15 に 158.0.8127.107-1 の arm64 を取れた）。⚠️ この .deb は apt の索引の
# 署名で確かめられない（https の dl.google.com を信じるだけ）。pool から消えた版はビルドが止まる。
# 入っている版は `docker run --rm --entrypoint /opt/google/chrome/chrome chrome-devtools-mcp-compose:local --version`。
ARG CHROME_VERSION=

# 1. ca-certificates: Google のリポジトリは https なので先に Debian のミラー（http）から入れる
# 2. /etc/default/google-chrome: deb の postinst が自分のリポジトリ設定（google-chrome.sources）
#    を足すのを止める（repo_add_once="false"）。設定はこのファイルの sources.list.d だけにする
# 3. google-chrome-stable: ブラウザ本体（/opt/google/chrome/chrome）
#    fonts-noto-cjk: 日本語ページのスクリーンショットが豆腐にならないように
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/google-chrome.asc] https://dl.google.com/linux/chrome/deb/ stable main" \
      > /etc/apt/sources.list.d/google.list \
 && echo 'repo_add_once="false"' > /etc/default/google-chrome \
 && apt-get update \
 && if [ -n "$CHROME_VERSION" ]; then \
      node -e 'fetch(process.argv[1]).then(async (r) => { if (!r.ok) throw new Error(`${r.status} ${r.url}`); require("node:fs").writeFileSync("/tmp/chrome.deb", Buffer.from(await r.arrayBuffer())); })' \
        "https://dl.google.com/linux/chrome/deb/pool/main/g/google-chrome-stable/google-chrome-stable_${CHROME_VERSION}_$(dpkg --print-architecture).deb" \
      && apt-get install -y --no-install-recommends /tmp/chrome.deb fonts-noto-cjk \
      && rm /tmp/chrome.deb; \
    else \
      apt-get install -y --no-install-recommends google-chrome-stable fonts-noto-cjk; \
    fi \
 && rm -rf /var/lib/apt/lists/*

# chrome-devtools-mcp の版。空なら npm の latest。固定したいときは compose / .env の
# MCP_VERSION に `1.12.0` の形で渡す（CHROME_VERSION と同じ流儀）。
# ⚠️ npm の層もビルドキャッシュに残るので、最新を取り込むには `docker compose build --no-cache`。
ARG MCP_VERSION=
RUN npm install -g "chrome-devtools-mcp@${MCP_VERSION:-latest}" \
 && npm cache clean --force

# 実行系は bun。node:24 の土台（Chrome、uid 1000 の node、プロファイルの置き場）はそのままにして、bun を1本足し、
# node をそれへの symlink にする（entrypoint.sh も chrome-devtools-mcp の `#!/usr/bin/env node` も、そのまま bun で走る）。
# npm は上の層で使い終わっている。node の名前で bun を呼ぶと `node --version` は通らない（`node -e` やスクリプトは走る）。
# bun の版は下の札（oven/bun の Debian の札）を書き換えて上げる。
COPY --from=oven/bun:1.4.5-debian /usr/local/bin/bun /usr/local/bin/bun
RUN ln -sf /usr/local/bin/bun /usr/local/bin/node

# 入口のスクリプトと、CDP をホストへ出すときの転送役（どちらも依存なし）
COPY --chmod=755 entrypoint.sh /usr/local/bin/chrome-devtools-mcp-entrypoint
COPY --chmod=644 cdp-forward.js /usr/local/bin/cdp-forward.js

# root では動かさない。--no-sandbox と root が重なると、レンダラが破られたときコンテナの
# root まで届く。node イメージ付属の非特権ユーザー（uid 1000）で動かす。
# Chrome も MCP もこのユーザーで動くことは実測済み（user-data-dir は /tmp の下）。
USER node

# プロファイルを残す人のボリュームを付ける場所（gateway の GATEWAY_PERSIST_USERS）。空の名前付きボリュームを
# ここに付けると、Docker がこのディレクトリの持ち主と権限（node、700）をボリュームに写す。
# 無いところに付けると root の 755 になって、node の Chrome が書けない。
RUN mkdir -m 700 /home/node/chrome-profile

# 入口は entrypoint.sh（引数をそのまま MCP サーバに渡す。環境変数 CDP_PORT があれば、その接続の
# Chrome の CDP をホストへ出す準備もする）。引数を渡さなければ CMD の既定＝MCP がコンテナの中で
# 自分の Chrome を起こす（puppeteer が /opt/google/chrome/chrome を見つけるので --executablePath は
# 要らない。pipe で繋ぐので、CDP_PORT を付けない限りポートは開かない）。
#   --headless                       画面は無い
#   --isolated                       使い捨ての user-data-dir（コンテナごと消える）
#   --chromeArg=--no-sandbox         Docker 既定の seccomp では sandbox が使えない（README「注意」）
#   --chromeArg=--js-flags=...       1ページが V8 ヒープを食い潰しても 512MB で止める
#   --no-usage-statistics / --no-performance-crux  Google へ送らない
# 常駐ブラウザに相乗りするときは、引数を全部渡して差し替える（compose の mcp-shared を参照）。
ENTRYPOINT ["/usr/local/bin/chrome-devtools-mcp-entrypoint"]
CMD ["--headless", "--isolated", "--chromeArg=--no-sandbox", "--chromeArg=--js-flags=--max-old-space-size=512", "--no-usage-statistics", "--no-performance-crux"]
