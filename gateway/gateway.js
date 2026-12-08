// chrome-devtools-mcp-compose の HTTP ゲートウェイ。MCP の Streamable HTTP（2025-03-26 / 2025-06-18）を受け、
// ログインした人（認証の入口が付ける X-Forwarded-Email）ごとに Chrome のコンテナを1つ起こして、
// その人の MCP セッションは全部その1つを共有する。
//
//   MCP セッション … 軽い札（ID と持ち主の鍵だけ）。initialize のたびに作り、DELETE か期限で消す。コンテナは起こさない。
//   バックエンド   … 人（鍵）ごとに1つ。`docker run -i --rm chrome-devtools-mcp-compose:local` の stdio に chrome-devtools-mcp が1本。
//                    gateway が自分で1回だけ initialize し、以後は各セッションの initialize にキャッシュで答える。
//                    各セッションの要求は JSON-RPC の id を振り直して同じバックエンドに流し、返事を元の HTTP 要求へ戻す。
//
// なぜ人ごとか: ChatGPT のコネクタはツールを呼ぶたびに新しい MCP セッション（initialize）を開いて閉じない。
// セッションごとに Chrome を起こすと、1回目の navigate と2回目の list_pages が別のブラウザを見てしまう。
//
// プロファイルを残す人（PERSIST_USERS に並べたメールアドレス）だけは、人ごとのディレクトリ（PROFILES_HOST_DIR の下、
// 名前は鍵の sha256 の頭 16 桁）を Chrome のプロファイルにバインドして、--isolated を外して起こす。
// 止めても次に同じプロファイルで起きる（ログインが残る）。ディレクトリの名前は鍵の sha256 から決める
// （鍵の文字列をそのまま名前やパスにしない）。それ以外の人は使い捨て。
//
// 依存なし（node の標準ライブラリだけ）。コンテナを起こすために /var/run/docker.sock が要る
// （＝このプロセスは箱の docker を握る。起こすコマンドは固定で、クライアントの文字列は一切渡さない）。
//
// 認証: AGENT_MCP_TOKEN と一致する `Authorization: Bearer ...` が無い要求は 401。前に立てる
// sigbit/mcp-auth-proxy（Google ログイン）が、通った要求にこの固定の Bearer と X-Forwarded-Email を付けて流す。
// 空なら起動しない（鍵なしで開けない）。
'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');

const int = (v, d) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : d);

// MCP に渡す引数の既定。Dockerfile の CMD と同じ4本＋次の3つ:
//   --no-file-navigations          file: への遷移を止める
//   --blockedUrlPattern=...        クラウドのメタデータ（169.254.169.254）と docker0 のゲートウェイ（172.17.0.1）
//                                  への遷移とリクエストを止める（ホスト名での指定を迂回する DNS は止められない。README）
const DEFAULT_MCP_ARGS = [
  '--headless',
  '--isolated',
  '--chromeArg=--no-sandbox',
  '--chromeArg=--js-flags=--max-old-space-size=512',
  '--no-usage-statistics',
  '--no-performance-crux',
  '--no-file-navigations',
  '--blockedUrlPattern=*://169.254.169.254:*/*',
  '--blockedUrlPattern=*://172.17.0.1:*/*',
].join(' ');

const cfg = {
  port: int(process.env.PORT, 10701),
  host: process.env.HOST || '0.0.0.0',
  token: process.env.AGENT_MCP_TOKEN || '',
  image: process.env.MCP_IMAGE || 'chrome-devtools-mcp-compose:local',
  maxSessions: int(process.env.MAX_SESSIONS, 0), // 軽い札の上限（0 は上限なし）。超えたら一番古いものから捨てる。札は無使用の期限で消える
  maxBackends: int(process.env.MAX_BACKENDS, 0), // Chrome のコンテナ（人）の同時数の上限（0 は上限なし。入れる人は認証で絞ってある）
  sessionTtlMs: int(process.env.SESSION_TTL_MS, 6 * 60 * 60 * 1000), // 札が使われないまま残る時間
  backendIdleMs: int(process.env.BACKEND_IDLE_MS, 30 * 60 * 1000), // 呼び出しが無いまま Chrome を止めるまで
  callTimeoutMs: int(process.env.CALL_TIMEOUT_MS, 10 * 60 * 1000), // 1回の呼び出しの上限（超えたらエラーで返す）
  startTimeoutMs: int(process.env.START_TIMEOUT_MS, 90 * 1000),
  memory: process.env.CONTAINER_MEMORY || '2g',
  mcpArgs: (process.env.MCP_ARGS ?? DEFAULT_MCP_ARGS).split(/\s+/).filter(Boolean),
  // プロファイルを残す人。カンマか空白で区切ったメールアドレス（大文字小文字は見ない）。'default' は入れられない
  persistUsers: new Set((process.env.PERSIST_USERS || '').split(/[\s,]+/).map((v) => v.trim().toLowerCase()).filter((v) => v && v !== 'default')),
  // プロファイルを残す人のディレクトリを置く、箱の上の絶対パス（docker run に渡すので、gateway の中のパスではない）。
  // 既定は compose を起こした場所の ./profiles（compose.yml の PROFILES_HOST_DIR）
  profilesHostDir: process.env.PROFILES_HOST_DIR || '',
  profileDir: '/home/node/chrome-profile', // イメージの中のプロファイルの置き場（Dockerfile で node の 700 に作ってある）
  stopGraceSec: int(process.env.STOP_GRACE_SEC, 20), // プロファイルを残す人の Chrome を止めるとき、書き終わるのを待つ秒数
  maxBody: 4 * 1024 * 1024,
  keepaliveMs: 15000,
};
const LABEL = 'chrome-devtools-mcp.owner=gateway';
// バックエンドに名乗る版。クライアントには、その人の要求した版（これ以下で既知のもの）を返す
const BACKEND_PROTOCOL = '2025-06-18';
const KNOWN_PROTOCOLS = ['2024-11-05', '2025-03-26', '2025-06-18'];

if (!cfg.token) {
  console.error('AGENT_MCP_TOKEN is required (refusing to start without auth)');
  process.exit(2);
}
if (cfg.persistUsers.size > 0 && !path.isAbsolute(cfg.profilesHostDir)) {
  console.error('PROFILES_HOST_DIR must be an absolute host path when PERSIST_USERS is set (refusing to start)');
  process.exit(2);
}

const log = (event, fields = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), event, ...fields }));
const idKey = (id) => JSON.stringify(id); // 1 と "1" を区別する
const sseSafe = (s) => s.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
const hash8 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 8);
// 人のプロファイルのディレクトリ名。鍵の文字列は入れず、sha256 の頭 16 桁（16 進）だけ
const profileId = (key) => crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
const persists = (key) => cfg.persistUsers.has(key);

const tokenDigest = crypto.createHash('sha256').update(`Bearer ${cfg.token}`).digest();
function authorized(req) {
  const h = req.headers.authorization;
  if (typeof h !== 'string') return false;
  return crypto.timingSafeEqual(crypto.createHash('sha256').update(h).digest(), tokenDigest);
}

// 認証の入口が確かめたメールアドレスが、Chrome の持ち主の鍵。無ければ 'default'（入口の後ろでは起きないはず）
function keyOf(req) {
  const h = req.headers['x-forwarded-email'];
  const v = typeof h === 'string' ? h.trim().toLowerCase().slice(0, 254) : '';
  return v || 'default';
}

const rpcResultError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

// ---- 1つの POST に対する応答（SSE か JSON）-------------------------------------------------

class Post {
  constructor(res, ids, asJson, sessionId) {
    this.res = res;
    this.remaining = new Set(ids.map(idKey));
    this.asJson = asJson;
    this.results = [];
    this.done = false;
    if (!asJson) {
      const headers = {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      };
      if (sessionId) headers['Mcp-Session-Id'] = sessionId;
      res.writeHead(200, headers);
      res.flushHeaders();
      this.timer = setInterval(() => this.write(': keepalive\n\n'), cfg.keepaliveMs);
      this.timer.unref();
    }
  }
  write(chunk) {
    if (!this.done && !this.res.writableEnded && !this.res.destroyed) this.res.write(chunk);
  }
  // バックエンドから来た1通（id は元の id に戻してある）。応答なら finish の判定もここで
  deliver(msg) {
    if (this.done) return;
    const isResponse = msg.method === undefined && msg.id !== undefined;
    if (this.asJson) {
      if (isResponse) this.results.push(msg);
    } else {
      this.write(`event: message\ndata: ${sseSafe(JSON.stringify(msg))}\n\n`);
    }
    if (isResponse) this.drop(msg.id);
  }
  // この id の返事はもう待たない（返した、取り消した）。全部そろったら閉じる
  drop(id) {
    this.remaining.delete(idKey(id));
    if (this.remaining.size === 0) this.finish();
  }
  finish(extraHeaders) {
    if (this.done) return;
    clearInterval(this.timer);
    if (this.asJson) {
      const body = JSON.stringify(this.results.length === 1 ? this.results[0] : this.results);
      this.res.writeHead(200, { 'Content-Type': 'application/json', ...extraHeaders });
      this.res.end(body);
    } else if (!this.res.writableEnded) {
      this.res.end();
    }
    this.done = true;
  }
  abort() {
    this.done = true;
    clearInterval(this.timer);
  }
}

// ---- セッション（軽い札）-------------------------------------------------------------------

const sessions = new Map();

function newSession(key, email) {
  while (cfg.maxSessions > 0 && sessions.size >= cfg.maxSessions) {
    let oldest = null;
    for (const s of sessions.values()) if (!oldest || s.lastActive < oldest.lastActive) oldest = s;
    sessions.delete(oldest.id);
    log('session_evicted', { session: oldest.id });
  }
  const s = { id: crypto.randomUUID(), key, lastActive: Date.now(), inflight: new Map() };
  sessions.set(s.id, s);
  log('session_open', { session: s.id, email, sessions: sessions.size });
  return s;
}

// ---- バックエンド（人ごとの Chrome のコンテナ1つ）-----------------------------------------

const backends = new Map(); // 鍵 -> Backend
// 鍵 -> 止めている最中のコンテナが消えきるまでの Promise。プロファイルを残す人は、前のコンテナが消えてから次を起こす
// （同じボリュームに Chrome が2つ付かないように）
const stoppingBackends = new Map();
let serverInit = null; // 最初に取れたバックエンドの initialize の結果。以後の initialize はこれで答える
let backendCounter = 0;

class Backend {
  constructor(key, email) {
    this.key = key;
    this.seq = ++backendCounter;
    this.name = `chrome-devtools-mcp-gw-${hash8(key)}-${this.seq}`;
    this.routes = new Map(); // バックエンドの id -> { post, origId, session, bt, origToken, t }
    this.progress = new Map(); // バックエンドの progressToken -> route
    this.nextId = 1;
    this.nextToken = 1;
    this.lastActive = Date.now();
    this.closed = false;
    this.ready = false;
    this.stderrTail = [];
    this.buf = '';
    this.readyP = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.readyP.catch(() => {}); // 待つ人が居なくても未処理の拒否にしない
    this.persist = persists(key);
    // --mount（-v と違い、無いソースのディレクトリを作らない）。無ければ起きずに止まり、理由が返る（README「プロファイルを残す人」）
    const profileArgs = this.persist
      ? ['--mount', `type=bind,source=${path.join(cfg.profilesHostDir, profileId(key))},target=${cfg.profileDir}`,
        '-e', `CHROME_PROFILE_DIR=${cfg.profileDir}`, '--label', 'chrome-devtools-mcp.profile=persist']
      : [];
    // プロファイルを残すときは --isolated（使い捨ての user-data-dir）を外す。entrypoint.sh が --userDataDir を足す
    const mcpArgs = this.persist ? cfg.mcpArgs.filter((a) => a !== '--isolated') : cfg.mcpArgs;
    const args = [
      'run', '-i', '--rm', '--init',
      '--name', this.name,
      '--memory', cfg.memory,
      '--pids-limit', '512',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--label', LABEL,
      '--label', `chrome-devtools-mcp.user=${hash8(key)}`,
      ...profileArgs,
      cfg.image,
      ...mcpArgs,
    ];
    this.child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => this.onStdout(d));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (d) => {
      for (const l of d.split('\n')) if (l) this.stderrTail.push(l.slice(0, 300));
      if (this.stderrTail.length > 30) this.stderrTail.splice(0, this.stderrTail.length - 30);
    });
    this.child.stdin.on('error', () => {});
    this.child.on('error', (err) => this.end(`spawn error: ${err.message}`));
    this.child.on('exit', (code, signal) => this.end(`docker run exited code=${code} signal=${signal}`));
    this.startTimer = setTimeout(() => { if (!this.ready) this.end('start timeout'); }, cfg.startTimeoutMs);
    this.startTimer.unref();
    log('backend_start', { container: this.name, email, persist: this.persist || undefined,
      profile: this.persist ? profileId(key) : undefined, backends: backends.size + 1 });
    // バックエンドの initialize は gateway が1回だけ自分で行う（クライアントの initialize は流さない）
    this.initId = this.nextId++;
    this.write({
      jsonrpc: '2.0', id: this.initId, method: 'initialize',
      params: { protocolVersion: BACKEND_PROTOCOL, capabilities: {}, clientInfo: { name: 'chrome-devtools-mcp-gateway', version: '1' } },
    });
  }

  write(msg) {
    if (this.closed || !this.child.stdin.writable) return false;
    this.child.stdin.write(`${JSON.stringify(msg)}\n`);
    return true;
  }

  onStdout(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { log('child_nonjson', { container: this.name, bytes: line.length }); continue; }
      this.fromChild(msg);
    }
  }

  fromChild(msg) {
    if (msg.method === undefined && msg.id !== undefined) {
      if (msg.id === this.initId) return this.onInitResult(msg);
      const route = this.routes.get(msg.id);
      if (!route) return; // 取り消した・時間切れ・クライアントが切った
      this.finishRoute(msg.id, route);
      this.lastActive = Date.now();
      route.post.deliver({ ...msg, id: route.origId });
      return;
    }
    if (msg.method !== undefined && msg.id !== undefined) {
      // サーバーからの要求（roots/list など）。クライアントの能力を空で名乗っているので来ないはず。断る
      log('child_request_refused', { container: this.name, method: msg.method });
      this.write(rpcResultError(msg.id, -32601, 'Method not found'));
      return;
    }
    if (msg.method === 'notifications/progress' && msg.params && this.progress.has(msg.params.progressToken)) {
      const route = this.progress.get(msg.params.progressToken);
      route.post.deliver({ ...msg, params: { ...msg.params, progressToken: route.origToken } });
      this.lastActive = Date.now();
      return;
    }
    // そのほかの通知（ログ、list_changed）は行き先が決まらないので捨てる（GET の流れは出さない）
  }

  onInitResult(msg) {
    clearTimeout(this.startTimer);
    if (msg.error || !msg.result) return this.end(`initialize failed: ${JSON.stringify(msg.error || {}).slice(0, 200)}`);
    if (!serverInit) {
      const r = msg.result;
      serverInit = { protocolVersion: r.protocolVersion, capabilities: r.capabilities || {}, serverInfo: r.serverInfo, instructions: r.instructions };
    }
    this.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    this.ready = true;
    this.lastActive = Date.now();
    log('backend_ready', { container: this.name, version: serverInit.serverInfo && serverInit.serverInfo.version });
    this.resolveReady(this);
  }

  // クライアントの要求1件をバックエンドへ。id と progressToken は振り直す
  forward(msg, post, session) {
    const bid = this.nextId++;
    const out = { ...msg, id: bid };
    const origToken = msg.params && msg.params._meta ? msg.params._meta.progressToken : undefined;
    let bt;
    if (origToken !== undefined) {
      bt = `gw${this.nextToken++}`;
      out.params = { ...msg.params, _meta: { ...msg.params._meta, progressToken: bt } };
    }
    const route = { post, origId: msg.id, session, bt, origToken, t: Date.now() };
    this.routes.set(bid, route);
    if (bt) this.progress.set(bt, route);
    session.inflight.set(idKey(msg.id), bid);
    this.lastActive = Date.now();
    if (!this.write(out)) {
      this.finishRoute(bid, route);
      post.deliver(rpcResultError(msg.id, -32603, 'browser backend is not running'));
    }
  }

  finishRoute(bid, route) {
    this.routes.delete(bid);
    if (route.bt) this.progress.delete(route.bt);
    route.session.inflight.delete(idKey(route.origId));
  }

  // クライアントの notifications/cancelled。行き先の呼び出しに伝え、その HTTP 応答は返事なしで閉じる
  cancel(session, requestId, reason) {
    const bid = session.inflight.get(idKey(requestId));
    if (bid === undefined) return;
    const route = this.routes.get(bid);
    if (!route) return;
    this.write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: bid, ...(reason ? { reason } : {}) } });
    this.finishRoute(bid, route);
    route.post.drop(route.origId);
  }

  end(reason) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.startTimer);
    if (backends.get(this.key) === this) backends.delete(this.key);
    for (const [bid, route] of [...this.routes]) {
      this.finishRoute(bid, route);
      route.post.deliver(rpcResultError(route.origId, -32603, `browser backend ended: ${reason}`));
    }
    if (!this.ready) this.rejectReady(new Error(reason));
    try { this.child.stdin.end(); } catch { /* 既に閉じている */ }
    if (this.persist) {
      // プロファイルを残す人: stdin を閉じると MCP が Chrome を閉じる（クッキーなどを書き出す）。それを待ってから消す。
      // docker stop は SIGTERM のあと stopGraceSec で SIGKILL。そのあと名前で確実に消す。消えきるまで次を起こさない
      const p = new Promise((resolve) => {
        execFile('docker', ['stop', '-t', String(cfg.stopGraceSec), this.name], { timeout: (cfg.stopGraceSec + 15) * 1000 }, () => {
          execFile('docker', ['rm', '-f', this.name], () => resolve());
        });
      });
      stoppingBackends.set(this.key, p);
      p.then(() => { if (stoppingBackends.get(this.key) === p) stoppingBackends.delete(this.key); });
    } else {
      // 子（docker run）が死んでいてもコンテナが残るのを避けて、名前で確実に消す
      execFile('docker', ['rm', '-f', this.name], () => {});
    }
    log('backend_stop', { container: this.name, reason, backends: backends.size,
      stderr_tail: reason.startsWith('docker run exited') || reason.startsWith('initialize') ? this.stderrTail.slice(-8) : undefined });
  }
}

class HttpError extends Error {
  constructor(status, code, message, headers) { super(message); this.status = status; this.code = code; this.headers = headers; }
}

// その人のバックエンドを返す（無ければ起こす）。起動が終わるまで待つ
async function getBackend(key, email) {
  let b = backends.get(key);
  if ((!b || b.closed) && stoppingBackends.has(key)) {
    await stoppingBackends.get(key); // 前のコンテナ（同じプロファイル）が消えきるのを待つ
    b = backends.get(key); // 待つあいだに別の要求が起こしていればそれを使う
  }
  if (!b || b.closed) {
    if (cfg.maxBackends > 0 && backends.size >= cfg.maxBackends) {
      log('backend_refused', { backends: backends.size, max: cfg.maxBackends });
      throw new HttpError(503, -32000, `Too many browser backends (max ${cfg.maxBackends}); try again later`, { 'Retry-After': '30' });
    }
    b = new Backend(key, email);
    backends.set(key, b);
  }
  await b.readyP;
  return b;
}

// ---- クライアントの initialize への答え -----------------------------------------------------

function initResultFor(requestedVersion) {
  let v = serverInit.protocolVersion;
  if (typeof requestedVersion === 'string' && KNOWN_PROTOCOLS.includes(requestedVersion) && requestedVersion < v) v = requestedVersion;
  const r = { protocolVersion: v, capabilities: serverInit.capabilities, serverInfo: serverInit.serverInfo };
  if (serverInit.instructions) r.instructions = serverInit.instructions;
  return r;
}

// ---- HTTP -------------------------------------------------------------------------------

function sendJson(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers });
  res.end(body);
}
const rpcError = (res, status, code, message, headers) =>
  sendJson(res, status, { jsonrpc: '2.0', id: null, error: { code, message } }, headers);

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > cfg.maxBody) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// 要求1件を処理して、返事を post に渡す（失敗は JSON-RPC のエラーにして返す）
async function handleRequest(msg, post, session, key, email) {
  try {
    if (msg.method === 'initialize') {
      // バックエンドを起こすのは、まだ何も取れていないときだけ。取れていれば（Chrome が止まっていても）キャッシュで答える
      if (!serverInit) await getBackend(key, email);
      const requested = msg.params && msg.params.protocolVersion;
      return post.deliver({ jsonrpc: '2.0', id: msg.id, result: initResultFor(requested) });
    }
    if (msg.method === 'ping') return post.deliver({ jsonrpc: '2.0', id: msg.id, result: {} });
    const backend = await getBackend(key, email);
    backend.forward(msg, post, session);
  } catch (err) {
    if (err instanceof HttpError) post.deliver(rpcResultError(msg.id, err.code, err.message));
    else post.deliver(rpcResultError(msg.id, -32603, `browser backend unavailable: ${String(err && err.message).slice(0, 200)}`));
  }
}

async function handleMcp(req, res) {
  if (!authorized(req)) {
    return rpcError(res, 401, -32001, 'unauthorized', { 'WWW-Authenticate': 'Bearer' });
  }
  const sid = req.headers['mcp-session-id'];
  const key = keyOf(req);
  const email = key === 'default' ? null : key;

  if (req.method === 'GET') {
    // 子からの通知を流す GET の SSE は出さない（仕様は 405 を許す）
    return rpcError(res, 405, -32000, 'Method not allowed', { Allow: 'POST, DELETE' });
  }
  if (req.method === 'DELETE') {
    const s = typeof sid === 'string' ? sessions.get(sid) : undefined;
    if (!s || s.key !== key) return rpcError(res, 404, -32001, 'Session not found');
    sessions.delete(s.id); // 札を消すだけ。Chrome は人のもので、止めるのはアイドルのとき
    log('session_close', { session: s.id, reason: 'client DELETE', sessions: sessions.size });
    res.writeHead(200);
    return res.end();
  }
  if (req.method !== 'POST') {
    return rpcError(res, 405, -32000, 'Method not allowed', { Allow: 'POST, DELETE' });
  }

  let msgs;
  try {
    const parsed = JSON.parse(await readBody(req));
    msgs = Array.isArray(parsed) ? parsed : [parsed];
    if (msgs.length === 0 || msgs.some((m) => !m || typeof m !== 'object' || m.jsonrpc !== '2.0')) throw new Error('not json-rpc');
  } catch (err) {
    if (err.status === 413) return rpcError(res, 413, -32600, 'Request body too large');
    return rpcError(res, 400, -32700, 'Parse error');
  }

  let session;
  let isNew = false;
  if (typeof sid === 'string' && sid) {
    session = sessions.get(sid);
    // 持ち主の鍵が違う札は、無いものとして扱う
    if (!session || session.key !== key) return rpcError(res, 404, -32001, 'Session not found'); // 仕様: クライアントは再 initialize する
  } else {
    if (msgs.length !== 1 || msgs[0].method !== 'initialize') {
      return rpcError(res, 400, -32000, 'Bad Request: No valid session ID provided');
    }
    session = newSession(key, email);
    isNew = true;
  }
  session.lastActive = Date.now();

  const requests = msgs.filter((m) => m.method !== undefined && m.id !== undefined);
  // 通知（cancelled だけバックエンドへ）と、クライアントからの返事（サーバーからの要求は出していないので捨てる）
  for (const m of msgs) {
    if (m.method === 'notifications/cancelled' && m.params && m.params.requestId !== undefined) {
      const b = backends.get(key);
      if (b && !b.closed) b.cancel(session, m.params.requestId, m.params.reason);
    }
  }
  if (requests.length === 0) {
    res.writeHead(202);
    return res.end();
  }
  for (const r of requests) {
    if (session.inflight.has(idKey(r.id))) {
      if (isNew) sessions.delete(session.id);
      return rpcError(res, 400, -32600, 'Duplicate request id in flight');
    }
  }

  const accept = String(req.headers.accept || '');
  const asJson = !accept.includes('text/event-stream') && accept.includes('application/json');
  const post = new Post(res, requests.map((r) => r.id), asJson, isNew ? session.id : undefined);
  res.on('close', () => {
    // クライアントが先に切った。返事が来ても書き先が無いので捨てる（呼び出し自体は止めない）
    if (!post.done) post.abort();
  });
  if (asJson && isNew) {
    // JSON 応答のときはヘッダを finish で書く。初期化応答にセッション ID を付ける
    const finish = post.finish.bind(post);
    post.finish = () => finish({ 'Mcp-Session-Id': session.id });
  }
  log('post', { session: session.id, methods: msgs.map((m) => m.method ?? 'response').slice(0, 5) });
  for (const r of requests) handleRequest(r, post, session, key, email);
}

const server = http.createServer((req, res) => {
  const path = (req.url || '').split('?')[0];
  if (path === '/healthz' && req.method === 'GET') {
    let inflight = 0;
    for (const b of backends.values()) inflight += b.routes.size;
    return sendJson(res, 200, { ok: true, sessions: sessions.size, backends: backends.size, inflight });
  }
  if (path === '/mcp') {
    handleMcp(req, res).catch((err) => {
      log('handler_error', { message: String(err && err.message) });
      if (!res.headersSent) rpcError(res, 500, -32603, 'Internal error');
      else res.end();
    });
    return;
  }
  rpcError(res, 404, -32000, 'Not found');
});

// ---- 掃除・起動・終了 -------------------------------------------------------------------

function sweep() {
  const now = Date.now();
  for (const s of [...sessions.values()]) {
    if (s.inflight.size === 0 && now - s.lastActive > cfg.sessionTtlMs) {
      sessions.delete(s.id);
      log('session_close', { session: s.id, reason: 'ttl', sessions: sessions.size });
    }
  }
  for (const b of [...backends.values()]) {
    // 長すぎる呼び出しはエラーで返して、その呼び出しの取り消しを伝える
    for (const [bid, route] of [...b.routes]) {
      if (now - route.t > cfg.callTimeoutMs) {
        b.write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: bid, reason: 'gateway call timeout' } });
        b.finishRoute(bid, route);
        route.post.deliver(rpcResultError(route.origId, -32001, `call timed out after ${cfg.callTimeoutMs} ms`));
      }
    }
    if (b.ready && b.routes.size === 0 && now - b.lastActive > cfg.backendIdleMs) b.end('idle timeout');
  }
}
setInterval(sweep, Math.min(30000, Math.max(1000, Math.floor(Math.min(cfg.backendIdleMs, cfg.callTimeoutMs) / 4)))).unref();

function removeStale() {
  return new Promise((resolve) => {
    execFile('docker', ['ps', '-aq', '--filter', `label=${LABEL}`], (err, out) => {
      const ids = String(out || '').split('\n').filter(Boolean);
      if (err || ids.length === 0) return resolve(ids.length);
      execFile('docker', ['rm', '-f', ...ids], () => resolve(ids.length));
    });
  });
}

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log('shutdown', { signal, backends: backends.size, sessions: sessions.size });
  server.close();
  for (const b of [...backends.values()]) b.end(`gateway ${signal}`);
  // docker rm -f の完了を少し待つ。プロファイルを残す人のコンテナは止まりきるまで待つ（compose の stop_grace_period の内）
  const waits = [...stoppingBackends.values()];
  setTimeout(() => process.exit(0), waits.length ? (cfg.stopGraceSec + 5) * 1000 : 3000).unref();
  if (waits.length) Promise.all(waits).then(() => process.exit(0));
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

removeStale().then((n) => {
  server.listen(cfg.port, cfg.host, () => {
    log('start', { listen: `${cfg.host}:${cfg.port}`, image: cfg.image, maxSessions: cfg.maxSessions, maxBackends: cfg.maxBackends,
      sessionTtlMs: cfg.sessionTtlMs, backendIdleMs: cfg.backendIdleMs, memory: cfg.memory, removedStale: n, mcpArgs: cfg.mcpArgs,
      persistUsers: cfg.persistUsers.size });
  });
});
