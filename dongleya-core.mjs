// dongleya-core.mjs — 懂了鸭（dongleya.qq.com）反代核心
// 登录态：本机 Chrome/Edge/Brave Local Storage leveldb 里抠 eureka_token（JWT，7 天）。
// API：/api/auth/me 校验、/api/models 模型表、/api/credits 额度、/api/credits/checkin 签到、/api/v3/chat 推理（SSE）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';

export const PROVIDER = 'dongleya';
export const ORIGIN = 'https://dongleya.qq.com';
export const API_BASE = `${ORIGIN}/api/v3`;
export const API_ROOT = `${ORIGIN}/api`;

// 实测自 /api/models（2026-12-09），config 的静态兜底
export const MODELS_FALLBACK = [
  { id: 'auto', provider: 'Auto' },
  { id: 'deepseek-v4.1-flash-1017', provider: 'DeepSeek', reasoningEfforts: ['low', 'medium', 'high', 'max'] },
  { id: 'deepseek-v4-pro-0813', provider: 'DeepSeek', reasoningEfforts: ['low', 'medium', 'high', 'max'] },
  { id: 'hy4-flash', provider: 'Hunyuan', reasoningEfforts: ['high'] },
  { id: 'hy4', provider: 'Hunyuan', reasoningEfforts: ['low', 'medium', 'high', 'max'] },
  { id: 'minimax-m4', provider: 'MiniMax' },
  { id: 'minimax-m3.1-flash', provider: 'MiniMax', reasoningEfforts: ['low', 'medium', 'high', 'max'] },
  { id: 'minimax-m3', provider: 'MiniMax' },
  { id: 'kimi-k3.1-pro', provider: 'Moonshot', reasoningEfforts: ['low', 'medium', 'high', 'max'] },
  { id: 'glm-5.4', provider: 'GLM' },
  { id: 'glm-5.3-flashx', provider: 'GLM', reasoningEfforts: ['low', 'high', 'max'] },
];

// ---------- 日志 ----------
const LOG_LIMIT = 80;
const logBuf = [];
export function log(msg) {
  try {
    const line = `[${new Date().toISOString()}] ${msg}`;
    logBuf.push(line);
    if (logBuf.length > LOG_LIMIT) logBuf.shift();
  } catch {}
}
export function recentLog(n = 10) { return logBuf.slice(-n); }
export function logoutHint() { cachedToken = null; cachedTokenAt = 0; }

// ---------- JWT 与浏览器 Local Storage ----------
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g;

function decodePayload(tok) {
  try {
    return JSON.parse(Buffer.from(String(tok).split('.')[1], 'base64url').toString('utf8'));
  } catch { return null; }
}

function browserRoots() {
  const lad = process.env.LOCALAPPDATA || '';
  return [
    path.join(lad, 'Google', 'Chrome', 'User Data'),
    path.join(lad, 'Microsoft', 'Edge', 'User Data'),
    path.join(lad, 'BraveSoftware', 'Brave-Browser', 'User Data'),
  ];
}

function listLeveldbDirs(root) {
  const out = [];
  let entries = [];
  try { entries = fs.readdirSync(root); } catch { return out; }
  for (const d of entries) {
    if (!(d === 'Default' || d.startsWith('Profile') || d === 'Guest Profile')) continue;
    for (const sub of ['Local Storage', 'Session Storage']) {
      for (const lv of ['leveldb', 'leveldb-bak']) {
        const p = path.join(root, d, sub, lv);
        try { if (fs.existsSync(p)) out.push(p); } catch {}
      }
    }
  }
  return out;
}

function scanJwts(dir) {
  const toks = new Set();
  let files = [];
  try { files = fs.readdirSync(dir); } catch { return []; }
  for (const f of files) {
    if (f === 'LOCK') continue;
    let buf;
    try { buf = fs.readFileSync(path.join(dir, f)); } catch { continue; }
    const s = buf.toString('latin1');
    let m;
    JWT_RE.lastIndex = 0;
    while ((m = JWT_RE.exec(s))) toks.add(m[0]);
  }
  return [...toks];
}

function dongleyaCandidates() {
  const cands = new Map();
  for (const root of browserRoots()) {
    for (const dir of listLeveldbDirs(root)) {
      for (const t of scanJwts(dir)) {
        const p = decodePayload(t);
        // 懂了鸭 token：payload 带 userId + provider，且未过期
        if (!p || !p.userId || !p.exp || !p.provider) continue;
        if (p.exp * 1000 < Date.now()) continue;
        const prev = cands.get(t);
        if (!prev || (p.exp || 0) > (prev.exp || 0)) cands.set(t, { token: t, payload: p, exp: p.exp });
      }
    }
  }
  return [...cands.values()].sort((a, b) => (b.exp || 0) - (a.exp || 0));
}

let cachedToken = null;
let cachedTokenAt = 0;
const TOKEN_CACHE_TTL_MS = 60 * 1000;

// 扫描本机登录态，逐个校验 /api/auth/me，返回第一个有效 token
export async function scanLocalTokens() {
  if (cachedToken && Date.now() - cachedTokenAt < TOKEN_CACHE_TTL_MS) return cachedToken;
  const cands = dongleyaCandidates();
  for (const c of cands) {
    try {
      const me = await fetchMe(c.token);
      if (me && me.user && me.user.id) {
        cachedToken = c;
        cachedTokenAt = Date.now();
        return c;
      }
    } catch {}
  }
  return null;
}

// ---------- 干净浏览器登录：新开一个没有任何登录态的 profile ----------
function browserExecutables() {
  const pf = process.env.ProgramFiles || '';
  const pf86 = process.env['ProgramFiles(x86)'] || '';
  const lad = process.env.LOCALAPPDATA || '';
  return [
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(lad, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(lad, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(lad, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
  ];
}

export function findLoginBrowser() {
  for (const exe of browserExecutables()) {
    try { if (exe && fs.existsSync(exe)) return exe; } catch {}
  }
  return null;
}

// 启动一个独立 user-data-dir 的浏览器窗口（没有 cookie / localStorage），返回句柄
export function launchLoginBrowser(targetUrl) {
  const exe = findLoginBrowser();
  if (!exe) return null;
  const dir = path.join(
    os.tmpdir(),
    'dongleya-login-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
  );
  fs.mkdirSync(dir, { recursive: true });
  const args = [
    `--user-data-dir=${dir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-features=Translate',
    '--new-window',
    targetUrl,
  ];
  let proc = null;
  try {
    proc = spawn(exe, args, { detached: true, stdio: 'ignore' });
    proc.unref();
  } catch (e) {
    log('launch browser failed: ' + ((e && e.message) || e));
    return null;
  }
  log(`login browser started pid=${proc && proc.pid} dir=${dir}`);
  return { exe, dir, proc };
}

// 扫一个独立 profile 的 Local Storage（Chrome/Edge 的 --user-data-dir 下是 Default）
export function scanProfileJwts(profileDir) {
  const dirs = [];
  try {
    for (const d of fs.readdirSync(profileDir)) {
      if (!(d === 'Default' || d.startsWith('Profile') || d === 'Guest Profile')) continue;
      for (const sub of ['Local Storage', 'Session Storage']) {
        for (const lv of ['leveldb', 'leveldb-bak']) {
          const p = path.join(profileDir, d, sub, lv);
          try { if (fs.existsSync(p)) dirs.push(p); } catch {}
        }
      }
    }
  } catch {}
  const cands = new Map();
  for (const dir of dirs) {
    for (const t of scanJwts(dir)) {
      const p = decodePayload(t);
      // 懂了鸭 JWT 的 payload 带 userId + provider；不带 provider 的别家 JWT 直接跳过
      if (!p || !p.userId || !p.exp || !p.provider) continue;
      if (p.exp * 1000 < Date.now()) continue;
      const prev = cands.get(t);
      if (!prev || (p.exp || 0) > (prev.exp || 0)) cands.set(t, { token: t, payload: p, exp: p.exp });
    }
  }
  return [...cands.values()].sort((a, b) => (b.exp || 0) - (a.exp || 0));
}

// 轮询该 profile，直到出现有效登录态
export async function waitForLoginInProfile(profileDir, { signal, timeoutMs = 10 * 60 * 1000, intervalMs = 3000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal && signal.aborted) return { ok: false, error: '登录已取消' };
    for (const c of scanProfileJwts(profileDir)) {
      try {
        const me = await fetchMe(c.token);
        if (me && me.user && me.user.id) {
          cachedToken = c;
          cachedTokenAt = Date.now();
          return { ok: true, token: c.token, exp: c.exp, user: me.user };
        }
      } catch {}
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return { ok: false, error: '超时未检测到登录态' };
}

export function closeLoginBrowser(handle) {
  if (!handle || !handle.proc) return;
  const pid = handle.proc.pid;
  try {
    if (process.platform === 'win32' && pid) {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    } else {
      handle.proc.kill('SIGTERM');
    }
  } catch (e) {
    log('close browser failed: ' + ((e && e.message) || e));
  }
}

export function cleanupLoginBrowser(handle) {
  if (!handle) return;
  closeLoginBrowser(handle);
  const dir = handle.dir;
  setTimeout(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch (e) {
      log('profile cleanup failed: ' + ((e && e.message) || e));
    }
  }, 3000);
}

// 把 magpie 保存的 auth 解析成上游 token
export async function resolveToken(auth) {
  if (!auth) return (await scanLocalTokens())?.token || null;
  // 粘贴 token 模式：magpie 存 { type:'api', key }
  if (auth.type === 'api' && auth.key) return String(auth.key);
  const aid = String(auth.accountId || (auth.metadata && auth.metadata.userId) || '');
  if (cachedToken && Date.now() - cachedTokenAt < TOKEN_CACHE_TTL_MS) {
    if (!aid || String(cachedToken.payload.userId) === aid) return cachedToken.token;
  }
  const c = await scanLocalTokens();
  if (c) return c.token;
  return null;
}

// ---------- 通用请求（必须带同源头：上游 403 Invalid client 的教训） ----------
function defaultHeaders(token) {
  return {
    accept: 'application/json',
    'content-type': 'application/json',
    origin: ORIGIN,
    referer: `${ORIGIN}/create`,
    'user-agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

async function requestJson(url, { token, method = 'GET', body, signal } = {}) {
  const r = await fetch(url, {
    method,
    headers: defaultHeaders(token),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(signal ? { signal } : {}),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!r.ok) {
    const e = new Error(`${url} ${r.status}: ${(json && (json.message || json.codeName)) || text.slice(0, 200)}`);
    e.status = r.status;
    if (!token && r.status === 401) e.signIn = 'expired';
    throw e;
  }
  if (!json) {
    const e = new Error(`${url} 返回非 JSON`);
    e.status = r.status;
    throw e;
  }
  return json;
}

export async function fetchMe(token, signal) {
  const j = await requestJson(`${API_ROOT}/auth/me`, { token, signal });
  if (!j || !j.success || !j.data || !j.data.user || !j.data.user.id) {
    const e = new Error('auth/me 返回异常');
    e.signIn = 'expired';
    throw e;
  }
  return j.data;
}

export async function fetchModels(signal) {
  return requestJson(`${API_ROOT}/models`, { signal });
}

export async function fetchCredits(token, signal) {
  return requestJson(`${API_ROOT}/credits`, { token, signal });
}

export async function doCheckin(token, signal) {
  return requestJson(`${API_ROOT}/credits/checkin`, { token, method: 'POST', body: {}, signal });
}

// ---------- 插件内自动签到（不依赖宿主日程，按北京日一天一次） ----------
function beijingDayKey() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

let autoCheckinBusy = false;

export async function maybeAutoCheckin(token, stateFile) {
  if (!token || !stateFile || autoCheckinBusy) return null;
  const day = beijingDayKey();
  let st = {};
  try { st = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
  if (st && st.lastDay === day) return null;
  autoCheckinBusy = true;
  try {
    const r = await doCheckin(token);
    const d = (r && r.data) || {};
    const rec = {
      lastDay: day,
      at: new Date().toISOString(),
      outcome: d.alreadyCheckedIn ? 'done' : 'claimed',
      credits: Number(d.credits || 0),
    };
    try { fs.writeFileSync(stateFile, JSON.stringify(rec)); } catch {}
    log(`auto checkin: ${rec.outcome}${rec.credits ? ' +' + rec.credits : ''}`);
    return rec;
  } catch (e) {
    log('auto checkin failed: ' + ((e && e.message) || e));
    return null;
  } finally {
    autoCheckinBusy = false;
  }
}

export function checkinStatePath(directory) {
  return path.join(directory || process.env.TEMP || '.', 'plugin-dongleya-checkin.json');
}

// ---------- chat completions → 懂了鸭 /api/v3/chat ----------
// 上游同一会话同一时刻只允许一个生成（并发会 409 GENERATION_IN_PROGRESS），且会话历史会
// 累加到 prompt_tokens 里。magpie 每轮都自带完整 messages，所以每次请求开一个独立会话。
function upstreamSessionId() {
  const hex = () => Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0');
  return `eureka_magpie_${hex()}${hex()}`;
}

function normalizeMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages
    .filter((m) => m && typeof m === 'object')
    .map((m) => {
      let content = m.content;
      if (Array.isArray(content)) {
        content = content
          .map((p) => (typeof p === 'string' ? p : p && (p.text || p.content) ? p.text || p.content : ''))
          .join('');
      }
      return { role: String(m.role || 'user'), content: typeof content === 'string' ? content : String(content ?? '') };
    })
    .filter((m) => m.content !== '' || m.role === 'assistant');
}

function sseEventToChunk(model, id, created) {
  return (event, data, emit) => {
    if (!data) return;
    let j = null;
    try { j = JSON.parse(data); } catch { return; }
    if (!j || typeof j !== 'object') return;
    const type = j.type || event;
    if (type === 'reasoning-delta') {
      if (j.delta) emit({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { reasoning_content: j.delta }, finish_reason: null }] });
      return;
    }
    if (type === 'text-delta') {
      if (j.delta) emit({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: j.delta }, finish_reason: null }] });
      return;
    }
    if (type === 'finish') {
      const u = j.usage || {};
      const prompt = Number(u.inputTokens || 0);
      const completion = Number(u.outputTokens || 0);
      emit({
        id, object: 'chat.completion.chunk', created, model,
        choices: [{ index: 0, delta: {}, finish_reason: j.finishReason === 'length' ? 'length' : 'stop' }],
        usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
      });
    }
    // session-created / custom / data-om-status / billing-usage / stream-checkpoint 不转给客户端
  };
}

function parseFrames(buffer, onFrame) {
  let idx;
  while ((idx = buffer.indexOf('\n\n')) >= 0) {
    const frame = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 2);
    let ev = 'message';
    const dataLines = [];
    for (const line of frame.split('\n')) {
      if (line.startsWith('event:')) ev = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length) onFrame(ev, dataLines.join('\n'));
  }
  return buffer;
}

function newChatId() {
  const hex = () => Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0');
  return `chatcmpl-${hex()}${hex()}`;
}

function sseToOpenAiStream(upstream, model) {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const id = newChatId();
  const created = Math.floor(Date.now() / 1000);
  const onEvent = sseEventToChunk(model, id, created);
  let sentFinish = false;
  let closed = false;
  return new ReadableStream({
    async start(controller) {
      const emit = (obj) => controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
      const finish = () => {
        if (closed) return;
        closed = true;
        if (!sentFinish) {
          emit({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        }
        controller.enqueue(enc.encode('data: [DONE]\n\n'));
        controller.close();
      };
      let buf = '';
      const reader = upstream.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          buf = parseFrames(buf, (ev, data) => {
            onEvent(ev, data, emit);
            if (/"type"\s*:\s*"finish"/.test(data)) sentFinish = true;
          });
        }
        buf += dec.decode();
        if (buf.trim()) parseFrames(buf + '\n\n', (ev, data) => {
          onEvent(ev, data, emit);
          if (/"type"\s*:\s*"finish"/.test(data)) sentFinish = true;
        });
        finish();
      } catch (e) {
        if (!closed) {
          closed = true;
          try {
            emit({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: `\n[上游流中断: ${(e && e.message) || e}]` }, finish_reason: 'stop' }] });
          } catch {}
          try { controller.enqueue(enc.encode('data: [DONE]\n\n')); controller.close(); } catch {}
        }
      }
    },
  });
}

async function sseToCompletion(upstream, model, accountId) {
  const dec = new TextDecoder();
  const text = await new Response(upstream).text();
  let content = '';
  let reasoning = '';
  let usage = null;
  const onFrame = (ev, data) => {
    let j = null;
    try { j = JSON.parse(data); } catch { return; }
    const type = (j && j.type) || ev;
    if (type === 'text-delta' && j.delta) content += j.delta;
    else if (type === 'reasoning-delta' && j.delta) reasoning += j.delta;
    else if (type === 'finish' && j.usage) {
      const input = Number(j.usage.inputTokens || 0);
      const output = Number(j.usage.outputTokens || 0);
      usage = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
    }
  };
  let buf = text;
  const i = buf.indexOf('\n\n');
  if (i < 0) {
    // 非 SSE 的错误体：原样抛回
    let j = null;
    try { j = JSON.parse(text); } catch {}
    const e = new Error((j && (j.message || j.codeName)) || '懂了鸭返回异常');
    e.status = 502;
    throw e;
  }
  buf = parseFrames(buf, onFrame);
  if (buf.trim()) parseFrames(buf + '\n\n', onFrame);
  const id = newChatId();
  const created = Math.floor(Date.now() / 1000);
  return new Response(
    JSON.stringify({
      id, object: 'chat.completion', created, model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content, ...(reasoning ? { reasoning_content: reasoning } : {}) },
          finish_reason: 'stop',
        },
      ],
      usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

// magpie 交给 loader.fetch 的请求：URL 以 /chat/completions 结尾，body 是 chat completions JSON
export function buildChatFetch(input, init, { auth, accountId } = {}) {
  return (async () => {
    const url = String(input && input.url ? input.url : input);
    let body = null;
    try { body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body ? JSON.parse(new TextDecoder().decode(init.body)) : {}; } catch { body = {}; }
    const model = String((body && body.model) || 'auto');
    const stream = !!(body && body.stream);
    // 只在 chat completions 上改写；其他路径原样转发
    if (!/\/chat\/completions(?:$|\?)/.test(url)) {
      return fetch(url, init);
    }
    const aid = String(accountId || 'default');
    const token = await resolveToken(auth);
    if (!token) {
      const e = new Error('懂了鸭没有可用登录态，请重新登录');
      e.signIn = 'expired';
      throw e;
    }
    const upstreamBody = {
      messages: normalizeMessages(body && body.messages),
      sessionId: upstreamSessionId(),
      lang: 'zh',
      extra: {
        model,
        modelUiId: model,
        modelSelectionSource: model === 'auto' ? 'unspecified' : 'user',
        photo3dGenerationEnabled: false,
        videoGenerationEnabled: false,
      },
    };
    const headers = defaultHeaders(token);
    headers.accept = 'text/event-stream';
    // 上游同一会话/账号偶发 409 GENERATION_IN_PROGRESS：短退避重试，仍失败就交给 magpie 路由
    const sendUpstream = () =>
      fetch(`${API_BASE}/chat`, {
        method: 'POST',
        headers,
        body: JSON.stringify(upstreamBody),
        ...(init && init.signal ? { signal: init.signal } : {}),
      });
    let upstream = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        upstream = await sendUpstream();
      } catch (e) {
        const err = new Error(`懂了鸭请求失败：${(e && e.message) || e}`);
        throw err;
      }
      if (upstream.status !== 409) break;
      let peek = '';
      try { peek = await upstream.clone().text(); } catch {}
      if (!/GENERATION_IN_PROGRESS|30032/i.test(peek)) break;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
    const ct = (upstream.headers.get('content-type') || '').toLowerCase();
    if (!upstream.ok) {
      // 401/403 交给 magpie 判定登录失效；其余原样返回
      return upstream;
    }
    if (!ct.includes('text/event-stream')) {
      // 上游返回 JSON（错误或非流）：原样返回
      return upstream;
    }
    if (stream) {
      return new Response(sseToOpenAiStream(upstream.body, model), {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
      });
    }
    return sseToCompletion(upstream.body, model, aid);
  })();
}