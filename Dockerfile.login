# login.sh 用。gateway のイメージ（headless 専用）に、画面つきの Chrome が dlopen する X の部品だけ足したもの。
# 無いと headed の Chrome は libX11-xcb.so.1 を開こうとして起動直後に SIGTRAP で落ちる。gateway のイメージは変えない。
ARG BASE=chrome-devtools-mcp-compose:local
FROM ${BASE}
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends libx11-xcb1 \
 && rm -rf /var/lib/apt/lists/*
USER node
