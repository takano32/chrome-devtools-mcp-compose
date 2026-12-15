#!/usr/bin/env python3
"""プロファイルを残す人の Chrome が、どの Google アカウントでログインしているかを見る（README「Google にログインする（X11）」の確かめ方）。

その人のプロファイルで Chrome を1回だけ起こし（gateway と同じイメージと縛り）、MCP の new_page で myaccount.google.com を開いて、
アカウントのボタンからメールアドレスだけを出す。パスワードもクッキーの値も読まない。その人の gateway の Chrome が動いているときは
同じプロファイルを2つで開かないよう、起こさずに断る（login.sh と同じく、そのときは gateway の側で確かめる）。

  python3 check-login.py <メールアドレス> [<メールアドレス> …]
"""
import hashlib
import json
import os
import re
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
IMAGE = "chrome-devtools-mcp-compose:local"


def check(email: str) -> str:
    key = email.strip().lower()
    h = hashlib.sha256(key.encode()).hexdigest()[:16]
    prof = os.path.join(HERE, "profiles", h)
    if not os.path.isdir(prof):
        return f"{email}: プロファイルが無い（{prof}）"
    busy = subprocess.run(["docker", "ps", "-q", "--filter", f"label=chrome-devtools-mcp.user={h[:8]}"],
                          capture_output=True, text=True, check=False).stdout.strip()
    if busy:
        return f"{email}: その人の Chrome が動いている（{busy}）ので起こさない"
    args = ["docker", "run", "-i", "--rm", "--init", "--name", f"chrome-check-{h[:8]}", "--memory", "2g", "--pids-limit", "512",
            "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
            "--label", "chrome-devtools-mcp.owner=login", "--label", f"chrome-devtools-mcp.user={h[:8]}",
            "--mount", f"type=bind,source={prof},target=/home/node/chrome-profile", "-e", "CHROME_PROFILE_DIR=/home/node/chrome-profile",
            IMAGE, "--headless", "--chromeArg=--no-sandbox", "--no-usage-statistics", "--no-performance-crux"]
    p = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    n = 0

    def call(method: str, params: dict | None = None, notify: bool = False) -> dict:
        nonlocal n
        msg: dict = {"jsonrpc": "2.0", "method": method, **({"params": params} if params is not None else {})}
        if not notify:
            n += 1
            msg["id"] = n
        p.stdin.write(json.dumps(msg) + "\n")
        p.stdin.flush()
        while not notify:
            line = p.stdout.readline()
            if not line:
                raise RuntimeError("MCP が閉じた")
            d = json.loads(line)
            if d.get("id") == n:
                return d
        return {}

    def text(r: dict) -> str:
        return "".join(c.get("text", "") for c in r.get("result", {}).get("content", []))

    try:
        call("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "check-login", "version": "0"}})
        call("notifications/initialized", notify=True)
        opened = text(call("tools/call", {"name": "new_page", "arguments": {"url": "https://myaccount.google.com"}}))
        pid = int(re.search(r"^(\d+): .*\[selected\]", opened, re.M).group(1))
        time.sleep(6)
        snap = text(call("tools/call", {"name": "take_snapshot", "arguments": {"pageId": pid}}))
    finally:
        p.stdin.close()
        p.wait(timeout=60)
    who = re.findall(r'button "Google アカウント: [^"(]*\(([^)]+)\)', snap)
    if who:
        mark = "" if who[0].lower() == key else "（違うアカウント）"
        return f"{email}: {who[0]} でログイン{mark}"
    return f"{email}: ログインしていない（アカウントのボタンが無い）"


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    for e in sys.argv[1:]:
        print(check(e))
