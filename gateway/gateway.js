// chrome-docker の HTTP ゲートウェイ。MCP の Streamable HTTP（2025-03-26 / 2025-06-18）を受け、
// MCP セッション1本ごとに `docker run -i --rm`（イメージは chrome-docker:local）を1つ起こして
// stdio でつなぐ。セッション = コンテナ1つ = Chrome 1本なので、タブ・クッキー・ネットワーク・メモリが
// セッション同士で分かれる（README「HTTP で出す」）。
//
// 依存なし（node の標準ライブラリだけ）。コンテナを起こすために /var/run/docker.sock が要る
// （＝このプロセスは箱の docker を握る。起こすコマンドは固定で、クライアントの文字列は一切渡さない）。
//
// 認証: AGENT_MCP_TOKEN と一致する `Authorization: Bearer ...` が無い要求は 401。前に立てる
// sigbit/mcp-auth-proxy（Google ログイン）が、通った要求にこの固定の Bearer を付けて流す。
// 空なら起動しない（鍵なしで開けない）。
'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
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
  port: int(process.env.PORT, 10703),
  host: process.env.HOST || '0.0.0.0',
  token: process.env.AGENT_MCP_TOKEN || '',
  image: process.env.MCP_IMAGE || 'chrome-docker:local',
  maxSessions: int(process.env.MAX_SESSIONS, 4),
  idleMs: int(process.env.SESSION_IDLE_MS, 30 * 60 * 1000),
  memory: process.env.CONTAINER_MEMORY || '2g',
  mcpArgs: (process.env.MCP_ARGS ?? DEFAULT_MCP_ARGS).split(/\s+/).filter(Boolean),
  maxBody: 4 * 1024 * 1024,
  keepaliveMs: 15000,
};
const LABEL = 'chrome-docker.owner=gateway';

if (!cfg.token) {
  console.error('AGENT_MCP_TOKEN is required (refusing to start without auth)');
  process.exit(2);
}

const log = (event, fields = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), event, ...fields }));
const idKey = (id) => JSON.stringify(id); // 1 と "1" を区別する
const sseSafe = (s) => s.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

const tokenDigest = crypto.createHash('sha256').update(`Bearer ${cfg.token}`).digest();
function authorized(req) {
  const h = req.headers.authorization;
  if (typeof h !== 'string') return false;
  return crypto.timingSafeEqual(crypto.createHash('sha256').update(h).digest(), tokenDigest);
}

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
  // 子から来た1通。応答なら finish の判定もここで
  deliver(msg) {
    if (this.done) return;
    const isResponse = msg.method === undefined && msg.id !== undefined;
    if (this.asJson) {
      if (isResponse) this.results.push(msg);
    } else {
      this.write(`event: message\ndata: ${sseSafe(JSON.stringify(msg))}\n\n`);
    }
    if (isResponse) {
      this.remaining.delete(idKey(msg.id));
      if (this.remaining.size === 0) this.finish();
    }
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

// ---- セッション（= コンテナ1つ）-----------------------------------------------------------

const sessions = new Map();
let spawnCounter = 0;

class Session {
  constructor(email) {
    this.id = crypto.randomUUID();
    this.name = `chrome-docker-gw-${this.id.slice(0, 8)}-${++spawnCounter}`;
    this.email = email || null;
    this.pending = new Map(); // id key -> Post
    this.posts = new Set();
    this.lastActive = Date.now();
    this.closed = false;
    this.stderrTail = [];
    this.buf = '';
    const args = [
      'run', '-i', '--rm', '--init',
      '--name', this.name,
      '--memory', cfg.memory,
      '--pids-limit', '512',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--label', LABEL,
      '--label', `chrome-docker.session=${this.id}`,
      cfg.image,
      ...cfg.mcpArgs,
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
    log('session_open', { session: this.id, container: this.name, email: this.email, sessions: sessions.size + 1 });
  }

  send(msg) {
    this.lastActive = Date.now();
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
      try { msg = JSON.parse(line); } catch { log('child_nonjson', { session: this.id, bytes: line.length }); continue; }
      this.lastActive = Date.now();
      this.fromChild(msg);
    }
  }

  fromChild(msg) {
    if (msg.method === undefined && msg.id !== undefined) {
      const post = this.pending.get(idKey(msg.id));
      if (post) {
        this.pending.delete(idKey(msg.id));
        post.deliver(msg);
        if (post.done) this.posts.delete(post);
      }
      return;
    }
    // 子から来たリクエスト・通知。開いている POST の1つに乗せる（なければ捨てる。GET の流れは出さない）
    for (const post of this.posts) {
      if (!post.done && !post.asJson) { post.deliver(msg); return; }
    }
    log('child_message_dropped', { session: this.id, method: msg.method });
  }

  // 終わらせる（DELETE、アイドル、子の死、ゲートウェイの終了）
  end(reason) {
    if (this.closed) return;
    this.closed = true;
    sessions.delete(this.id);
    for (const [key, post] of this.pending) {
      post.deliver({ jsonrpc: '2.0', id: JSON.parse(key), error: { code: -32603, message: `browser session ended: ${reason}` } });
    }
    this.pending.clear();
    for (const post of this.posts) post.finish();
    this.posts.clear();
    try { this.child.stdin.end(); } catch { /* 既に閉じている */ }
    // 子（docker run）が死んでいてもコンテナが残るのを避けて、名前で確実に消す
    execFile('docker', ['rm', '-f', this.name], () => {});
    log('session_close', { session: this.id, container: this.name, reason, sessions: sessions.size,
      stderr_tail: reason.startsWith('docker run exited') ? this.stderrTail.slice(-8) : undefined });
  }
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

async function handleMcp(req, res) {
  if (!authorized(req)) {
    return rpcError(res, 401, -32001, 'unauthorized', { 'WWW-Authenticate': 'Bearer' });
  }
  const sid = req.headers['mcp-session-id'];

  if (req.method === 'GET') {
    // 子からの通知を流す GET の SSE は出さない（仕様は 405 を許す）
    return rpcError(res, 405, -32000, 'Method not allowed', { Allow: 'POST, DELETE' });
  }
  if (req.method === 'DELETE') {
    const s = typeof sid === 'string' ? sessions.get(sid) : undefined;
    if (!s) return rpcError(res, 404, -32001, 'Session not found');
    s.end('client DELETE');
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
  let isInit = false;
  if (typeof sid === 'string' && sid) {
    session = sessions.get(sid);
    if (!session) return rpcError(res, 404, -32001, 'Session not found'); // 仕様: クライアントは再 initialize する
  } else {
    if (msgs.length !== 1 || msgs[0].method !== 'initialize') {
      return rpcError(res, 400, -32000, 'Bad Request: No valid session ID provided');
    }
    if (sessions.size >= cfg.maxSessions) {
      log('session_refused', { sessions: sessions.size, max: cfg.maxSessions });
      return rpcError(res, 503, -32000, `Too many browser sessions (max ${cfg.maxSessions}); try again later`, { 'Retry-After': '30' });
    }
    session = new Session(req.headers['x-forwarded-email']);
    sessions.set(session.id, session);
    isInit = true;
  }

  const requests = msgs.filter((m) => m.method !== undefined && m.id !== undefined);
  if (requests.length === 0) {
    // 通知・応答だけ（クライアントからサーバー要求への返事を含む）。子に渡して 202
    for (const m of msgs) session.send(m);
    res.writeHead(202);
    return res.end();
  }
  for (const r of requests) {
    if (session.pending.has(idKey(r.id))) return rpcError(res, 400, -32600, 'Duplicate request id in flight');
  }

  const accept = String(req.headers.accept || '');
  const asJson = !accept.includes('text/event-stream') && accept.includes('application/json');
  const post = new Post(res, requests.map((r) => r.id), asJson, isInit ? session.id : undefined);
  session.posts.add(post);
  for (const r of requests) session.pending.set(idKey(r.id), post);
  res.on('close', () => {
    if (!post.done) {
      // クライアントが先に切った。返事が来ても書き先が無いので外す（子はそのまま）
      post.abort();
      for (const [k, p] of session.pending) if (p === post) session.pending.delete(k);
    }
    session.posts.delete(post);
  });
  if (asJson && isInit) {
    // JSON 応答のときはヘッダを finish で書く。初期化応答にセッション ID を付ける
    const finish = post.finish.bind(post);
    post.finish = () => finish({ 'Mcp-Session-Id': session.id });
  }
  log('post', { session: session.id, methods: msgs.map((m) => m.method ?? 'response').slice(0, 5) });
  for (const m of msgs) session.send(m);
}

const server = http.createServer((req, res) => {
  const path = (req.url || '').split('?')[0];
  if (path === '/healthz' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, sessions: sessions.size });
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

// ---- 起動・終了 -------------------------------------------------------------------------

setInterval(() => {
  const now = Date.now();
  for (const s of sessions.values()) {
    if (s.posts.size === 0 && now - s.lastActive > cfg.idleMs) s.end('idle timeout');
  }
}, 30000).unref();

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
  log('shutdown', { signal, sessions: sessions.size });
  server.close();
  for (const s of [...sessions.values()]) s.end(`gateway ${signal}`);
  // docker rm -f の完了を少し待つ
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

removeStale().then((n) => {
  server.listen(cfg.port, cfg.host, () => {
    log('start', { listen: `${cfg.host}:${cfg.port}`, image: cfg.image, maxSessions: cfg.maxSessions, idleMs: cfg.idleMs,
      memory: cfg.memory, removedStale: n, mcpArgs: cfg.mcpArgs });
  });
});
