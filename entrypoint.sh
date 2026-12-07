#!/bin/sh
# chrome-devtools-mcp-compose の入口。引数はそのまま chrome-devtools-mcp に渡す（既定は Dockerfile の CMD）。
#
# CDP_PORT が設定されていれば、その接続の Chrome の CDP をホストから使えるようにする:
#   1. MCP に --chromeArg=--remote-debugging-port=$CDP_PORT を足す
#      （Chrome はコンテナの 127.0.0.1:$CDP_PORT にしか束縛しない）
#   2. cdp-forward.js が、コンテナの外向き IP の同じ番号で待ち、127.0.0.1:$CDP_PORT へ転送する
#      （docker-proxy はコンテナの IP に繋ぎに来るので、この転送役が要る）
#   ホスト側は `-p 127.0.0.1:$CDP_PORT:$CDP_PORT` で受ける（README「CDP をホストから使う」）。
# CDP_PORT が無ければ何も開かない（既定）。
#
# CHROME_PROFILE_DIR が設定されていれば、そこを Chrome のプロファイル（--userDataDir）にする
# （gateway が、プロファイルを残す人のボリュームをそこに付けて渡す。引数に --isolated を入れないこと）。
# 前のコンテナが SIGKILL などで止まると、プロファイルに SingletonLock・SingletonSocket・SingletonCookie
# が残る。中身は前のコンテナのホスト名と PID で、Chrome は「別の機械が使用中」と見て起きない。
# このボリュームを付けるのは同時に1つのコンテナだけ（gateway が守る）なので、起きる前に消してよい。
set -eu

if [ -n "${CHROME_PROFILE_DIR:-}" ]; then
  rm -f "$CHROME_PROFILE_DIR/SingletonLock" "$CHROME_PROFILE_DIR/SingletonSocket" "$CHROME_PROFILE_DIR/SingletonCookie"
  set -- "$@" "--userDataDir=$CHROME_PROFILE_DIR"
fi

if [ -n "${CDP_PORT:-}" ]; then
  # stdout は MCP の stdio なので、転送役の出力は stderr にだけ流す
  node /usr/local/bin/cdp-forward.js "$CDP_PORT" </dev/null >&2 &
  set -- "$@" "--chromeArg=--remote-debugging-port=$CDP_PORT"
fi

exec chrome-devtools-mcp "$@"
