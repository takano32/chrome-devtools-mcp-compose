# HTTP ゲートウェイ（gateway.js）。MCP の Streamable HTTP を受け、セッションごとに
# `docker run -i --rm chrome-devtools-mcp-compose:local` を起こして stdio でつなぐ。依存は docker の CLI 1本だけ
# （公式の docker:29-cli の静的バイナリを写す。箱の docker は 29.x）。
# ベースは chrome-devtools-mcp-compose の本体と同じ node:24-bookworm-slim（層が共有される）。
# 実行系は bun。本体と同じく bun を1本足して node をそれへの symlink にする（CMD と compose の healthcheck の `node` がそのまま bun で走る）。
FROM node:24-bookworm-slim

COPY --from=oven/bun:1.4.5-debian /usr/local/bin/bun /usr/local/bin/bun
RUN ln -sf /usr/local/bin/bun /usr/local/bin/node
COPY --from=docker:29-cli /usr/local/bin/docker /usr/local/bin/docker
COPY gateway.js /app/gateway.js

# root では動かさない。/var/run/docker.sock を読む権利は compose の group_add（docker グループ）で足す
USER node
WORKDIR /app
# 読み取り専用のファイルシステムでも docker の CLI が設定ディレクトリを作ろうとしないように
ENV DOCKER_CONFIG=/tmp/.docker
CMD ["node", "/app/gateway.js"]
