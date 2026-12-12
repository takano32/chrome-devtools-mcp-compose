#!/bin/bash
# その人の Chrome を画面つきで起こし、Google などに人の手でログインさせる補助（README「Google にログインする（X11）」）。
# 使い方: ssh -X（か -Y）で入ったシェルで  ./login.sh <メールアドレス>
# パスワードはこのスクリプトも AI も通らない（窓に直に打つ）。窓を閉じるとコンテナは消え、ロックは残らない。
set -eu
cd "$(dirname "$0")"

email=${1:-}
[ -n "$email" ] || { echo "使い方: $0 <メールアドレス>" >&2; exit 2; }
key=$(printf '%s' "$email" | tr '[:upper:]' '[:lower:]')
persist=$(sed -n 's/^GATEWAY_PERSIST_USERS=//p' .env | tail -1 | tr -d '"'"'")
ok=
for u in ${persist//,/ }; do [ "$(printf '%s' "$u" | tr '[:upper:]' '[:lower:]')" = "$key" ] && ok=1; done
[ -n "$ok" ] || { echo "$email は GATEWAY_PERSIST_USERS に無い" >&2; exit 1; }

[ -n "${DISPLAY:-}" ] || { echo "DISPLAY が空。ssh -X か -Y で入り直す" >&2; exit 1; }
case "$DISPLAY" in :*) echo "DISPLAY=$DISPLAY は手元の画面ではない（ssh -X の localhost:10.0 の形が要る）" >&2; exit 1;; esac

hash=$(printf '%s' "$key" | sha256sum | cut -c1-16)
h8=${hash:0:8}
profile=$PWD/profiles/$hash
[ -d "$profile" ] || { echo "プロファイルが無い: $profile" >&2; exit 1; }
IMAGE=chrome-devtools-mcp-compose:login
# 画面つき用のイメージ（Dockerfile.login。gateway のイメージに X の部品を足しただけ）。無いか、元のイメージが新しくなっていたら作る
base_id=$(docker image inspect -f '{{.Id}}' chrome-devtools-mcp-compose:local)
if [ "$(docker image inspect -f '{{index .Config.Labels "login.base"}}' "$IMAGE" 2>/dev/null)" != "$base_id" ]; then
  echo "画面つき用のイメージを作る"
  docker build -q -f Dockerfile.login --label "login.base=$base_id" -t "$IMAGE" . >/dev/null
fi

# その人のバックエンドだけ止める（gateway のラベルで絞る。ほかの人には触らない）。次の MCP 呼び出しで gateway が起こし直す
ids=$(docker ps -q --filter label=chrome-devtools-mcp.owner=gateway --filter "label=chrome-devtools-mcp.user=$h8")
if [ -n "$ids" ]; then
  echo "その人の Chrome（gateway のコンテナ）を止める: $ids"
  # shellcheck disable=SC2086
  docker stop -t 20 $ids >/dev/null
  # shellcheck disable=SC2086
  docker rm -f $ids >/dev/null 2>&1 || true
fi

# xauth の cookie を一時ファイルに（family を wildcard にして、ホスト名が違うコンテナでも効かせる）
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
xauth nlist "$DISPLAY" | sed -e 's/^..../ffff/' | xauth -f "$tmp/xauth" nmerge - 2>/dev/null
[ -s "$tmp/xauth" ] || { echo "xauth の cookie が取れない（DISPLAY=$DISPLAY）" >&2; exit 1; }
chmod 644 "$tmp/xauth"   # コンテナの uid 1000 が読む。置き場の $tmp は 700 なのでほかの人には開かない

echo "窓を起こす（閉じると終わる）。ログインしたら窓を閉じる"
# コンテナの中は uid 1000（node）のまま。残ったロックはコンテナの中で消す（ホストの takano32 は中を読めない）
docker run --rm --init --name "chrome-login-$h8" \
  --network host --shm-size 1g --memory 2g --pids-limit 512 \
  --cap-drop ALL --security-opt no-new-privileges \
  --label chrome-devtools-mcp.owner=login --label "chrome-devtools-mcp.user=$h8" \
  -e DISPLAY="$DISPLAY" -e XAUTHORITY=/tmp/xauth \
  -v "$tmp/xauth:/tmp/xauth:ro" \
  --mount "type=bind,source=$profile,target=/home/node/chrome-profile" \
  --entrypoint sh "$IMAGE" -c '
    p=/home/node/chrome-profile
    rm -f "$p/SingletonLock" "$p/SingletonSocket" "$p/SingletonCookie"
    exec /opt/google/chrome/chrome --user-data-dir="$p" --no-sandbox --no-first-run \
      --no-default-browser-check --disable-dev-shm-usage --disable-gpu \
      https://accounts.google.com'
echo "窓が閉じた。確かめ方は README「Google にログインする（X11）」"
