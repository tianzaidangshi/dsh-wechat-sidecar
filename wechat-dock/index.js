/**
 * 微信小窗（Wechat Dock）宿主半边。
 *
 * 负责：
 *  1. 起一个常驻 Python 侧车，只读「{{SAMPLE_GROUP_A_NAME}}」群的微信 DB，轮询后把消息状态推到内存；
 *  2. 在 DSH 自己的 webServer 上暴露同源接口，供右下角小窗读取与发送；
 *  3. 发送走已经验证过的 send_guard（群名↔room 硬绑定 + UIA 回车前回读）。
 *
 * 旧的 bridge/worker（{{INBOUND_GROUP_NAME}}自动回信）完全不动；这里只接「{{SAMPLE_GROUP_A_NAME}}」。
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE = '{{WORKSPACE_ROOT}}';
const RUNTIME = path.join(WORKSPACE, 'content', 'wechat-dock');
const HOST_LOG = path.join(RUNTIME, 'host.log');
const WORKER_ERR_LOG = path.join(RUNTIME, 'worker.stderr.log');
const PYTHON = '{{PYTHON_EXE}}';
const WORKER = path.join(HERE, 'dock_worker.py');
const PREFIX = '/wechat-dock';
const SEND_TIMEOUT_MS = 300_000;

// 附件流式读取：按真实类型交给 DSH，避免大图被当成 octet-stream 普通文件或整份读入宿主内存。
const ATTACHMENT_MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.silk': 'application/octet-stream',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
};
function attachmentMime(filePath) {
  return ATTACHMENT_MIME[path.extname(String(filePath || '')).toLowerCase()] || 'application/octet-stream';
}

export const name = 'wechat-dock';
export const inject = ['webServer'];

function logLine(text) {
  try {
    mkdirSync(RUNTIME, { recursive: true });
    appendFileSync(HOST_LOG, `${new Date().toISOString()} ${text}\n`, 'utf8');
  } catch {
    /* 日志目录不可写不应阻止小窗 */
  }
}

function sendJson(res, statusCode, payload) {
  try {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    res.writeHead(statusCode, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': body.length,
    });
    res.end(body);
  } catch (err) {
    try { res.destroy(); } catch { /* ignore */ }
    logLine(`sendJson failed: ${err?.stack || err}`);
  }
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求内容过大'));
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('请求 JSON 无效'));
      }
    });
    req.on('error', reject);
  });
}

export function apply(ctx) {
  const server = ctx?.webServer ?? (typeof ctx?.get === 'function' ? ctx.get('webServer') : undefined);
  if (!server || typeof server.register !== 'function') {
    logLine('webServer unavailable; dock not registered');
    return;
  }

  mkdirSync(RUNTIME, { recursive: true });
  let child = null;
  let disposed = false;
  let restartTimer = null;
  let buffer = '';
  let sending = false;
  let lastReceiveAt = 0;
  let state = {
    ok: false,
    status: 'starting',
    accountId: null,
    accountLabel: '',
    accounts: [],
    group: '',
    room: '',
    activeId: null,
    messages: [],
    conversations: [],
    error: null,
    updated_at: null,
  };
  const pending = new Map();
  const pendingAtt = new Map();
  const pendingAccount = new Map();

  function readSendMode() {
    try { const j = JSON.parse(readFileSync(path.join(RUNTIME, 'send-mode.json'), 'utf8')); return j.mode === 'dedicated' ? 'dedicated' : 'mirror'; } catch { return 'mirror'; }
  }

  function snapshot() {
    const mode = readSendMode();
    const activeAccount = (Array.isArray(state.accounts) ? state.accounts : []).find((a) => a && a.id === state.accountId);
    return {
      ...state,
      backend_pid: child?.pid ?? null,
      server_time: Date.now(),
      last_receive_at: lastReceiveAt || null,
      sendMode: mode,
      canSend: mode !== 'dedicated' && !!(activeAccount && activeAccount.canSend),
    };
  }

  function resolvePending(id, result) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    sending = false;
    p.resolve(result);
  }

  function onWorkerLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      logLine(`worker non-JSON line: ${line.slice(0, 300)}`);
      return;
    }
    lastReceiveAt = Date.now();
    if (msg?.type === 'state' && msg.state && typeof msg.state === 'object') {
      state = {
        ...msg.state,
        host_time: Date.now(),
      };
      return;
    }
    if (msg?.type === 'send_result') {
      const result = { ok: !!msg.ok, confirmed: !!msg.confirmed, error: msg.error || '', warning: msg.warning || '' };
      resolvePending(msg.id, result);
      return;
    }
    if (msg?.type === 'attachment_result') {
      const p = pendingAtt.get(String(msg.id || ''));
      if (p) { clearTimeout(p.timer); pendingAtt.delete(String(msg.id || '')); p.resolve(msg); }
      return;
    }
    if (msg?.type === 'account_result') {
      const p = pendingAccount.get(String(msg.id || ''));
      if (p) { clearTimeout(p.timer); pendingAccount.delete(String(msg.id || '')); p.resolve(msg); }
      return;
    }
    if (msg?.type === 'hello') {
      logLine(`dock-worker hello pid=${msg.pid} group=${msg.group}`);
      return;
    }
    if (msg?.type === 'fatal') {
      logLine(`dock-worker fatal: ${String(msg.error || '').slice(0, 1000)}`);
      state = { ...state, ok: false, status: 'error', error: msg.error || '侧车启动失败' };
    }
  }

  function startWorker() {
    if (disposed) return;
    if (!existsSync(PYTHON)) {
      state = { ...state, ok: false, status: 'error', error: `找不到 Python：${PYTHON}` };
      logLine(state.error);
      return;
    }
    buffer = '';
    try {
      child = spawn(PYTHON, [WORKER], {
        cwd: WORKSPACE,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      child = null;
      state = { ...state, ok: false, status: 'offline', error: `侧车启动失败：${err?.message || err}` };
      logLine(`spawn failed: ${err?.stack || err}`);
      if (!disposed) restartTimer = setTimeout(startWorker, 5000);
      return;
    }

    const me = child;
    state = { ...state, ok: false, status: 'starting', error: null };
    me.stdout.setEncoding('utf8');
    me.stdout.on('data', (chunk) => {
      if (child !== me) return;
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        if (line.trim()) onWorkerLine(line);
      }
    });
    me.stderr.setEncoding('utf8');
    me.stderr.on('data', (chunk) => {
      try {
        mkdirSync(RUNTIME, { recursive: true });
        appendFileSync(WORKER_ERR_LOG, chunk, 'utf8');
      } catch { /* ignore */ }
    });
    me.on('error', (err) => logLine(`dock-worker error: ${err?.stack || err}`));
    me.on('exit', (code, signal) => {
      if (child !== me) return;
      child = null;
      logLine(`dock-worker exited code=${code} signal=${signal}`);
      for (const id of [...pending.keys()]) {
        resolvePending(id, { ok: false, confirmed: false, error: '微信小窗侧车已退出，请稍后重试' });
      }
      for (const [id, p] of [...pendingAccount.entries()]) {
        clearTimeout(p.timer); pendingAccount.delete(id);
        p.resolve({ ok: false, error: '微信小窗侧车已退出，账号没有切换' });
      }
      state = { ...state, ok: false, status: 'offline', error: `侧车已退出（${code ?? signal ?? '未知'}），正在重连…` };
      if (!disposed) restartTimer = setTimeout(startWorker, 3000);
    });
  }

  function sendText(text, convId, accountId) {
    return new Promise((resolve) => {
      if (snapshot().canSend === false) return resolve({ ok: false, error: '当前账号在独立模式下只读，或尚未开放发送' });
      if (readSendMode() === 'dedicated') return resolve({ ok: false, error: '独立模式：小窗输入已关闭，仅保留读取与复制；请到微信端发送' });
      if (sending) return resolve({ ok: false, error: '上一条消息还在发送，请稍等' });
      if (!child || !child.stdin.writable) return resolve({ ok: false, error: '微信小窗还没连上，请稍等' });
      if (state.status === 'offline' || state.status === 'error') {
        return resolve({ ok: false, error: state.error || '微信小窗暂时不可用' });
      }
      const id = randomUUID();
      sending = true;
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        sending = false;
        resolve({ ok: false, error: '发送超时（300 秒）。请先看群消息确认是否已发出，不要重复发送。' });
      }, SEND_TIMEOUT_MS);
      pending.set(id, { resolve, timer });
      try {
        child.stdin.write(`${JSON.stringify({ cmd: 'send_text', id, text, convId, accountId })}\n`);
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        sending = false;
        resolve({ ok: false, error: `无法写入侧车：${err?.message || err}` });
      }
    });
  }

  function switchAccount(accountId) {
    return new Promise((resolve) => {
      if (sending) return resolve({ ok: false, error: '上一条消息还在发送，暂时不能切换账号' });
      if (!child || !child.stdin.writable || state.status === 'offline') return resolve({ ok: false, error: '微信小窗侧车还没连上，请稍后重试' });
      const account = (Array.isArray(state.accounts) ? state.accounts : []).find((a) => a && a.id === accountId);
      if (!account || !account.available) return resolve({ ok: false, error: account ? `「${account.label}」${account.status}，当前不可切换` : '未知账号' });
      if (account.id === state.accountId) return resolve({ ok: true, accountId, unchanged: true });
      const id = randomUUID();
      const timer = setTimeout(() => { pendingAccount.delete(id); resolve({ ok: false, error: '切换账号超时（20 秒），请重试' }); }, 20_000);
      pendingAccount.set(id, { resolve, timer });
      try { child.stdin.write(`${JSON.stringify({ cmd: 'select_account', id, accountId })}\n`); }
      catch (err) { clearTimeout(timer); pendingAccount.delete(id); resolve({ ok: false, error: `无法写入侧车：${err?.message || err}` }); }
    });
  }

  function materializeAttachment(mid) {
    return new Promise((resolve) => {
      if (!child || !child.stdin.writable || state.status === 'offline' || state.status === 'error') {
        return resolve({ ok: false, error: state.error || '微信小窗暂时不可用' });
      }
      const id = randomUUID();
      const timer = setTimeout(() => { pendingAtt.delete(id); resolve({ ok: false, error: '附件下载超时（180 秒）' }); }, 180_000);
      pendingAtt.set(id, { resolve, timer });
      try { child.stdin.write(`${JSON.stringify({ cmd: 'materialize_attachment', id, mid, accountId: state.accountId })}\n`); }
      catch (err) { clearTimeout(timer); pendingAtt.delete(id); resolve({ ok: false, error: `无法写入侧车：${err?.message || err}` }); }
    });
  }

  const offRoute = server.register({
    kind: 'prefix',
    path: PREFIX,
    handler: async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const pathname = url.pathname.replace(/\/+$/, '') || '/';
        const method = (req.method || 'GET').toUpperCase();

        if (method === 'GET' && pathname === `${PREFIX}/state`) {
          sendJson(res, 200, { ok: true, state: snapshot() });
          return;
        }
        if (method === 'POST' && pathname === `${PREFIX}/mode`) {
          let body;
          try { body = await readJsonBody(req); } catch (err) { sendJson(res, 400, { ok: false, error: err?.message || '请求无效' }); return; }
          const mode = body?.mode === 'dedicated' ? 'dedicated' : (body?.mode === 'mirror' ? 'mirror' : '');
          if (!mode) { sendJson(res, 400, { ok: false, error: 'mode 只能是 mirror 或 dedicated' }); return; }
          try {
            const r = spawnSync(PYTHON, [path.join(WORKSPACE, 'bridge', 'worker', 'send_mode.py'), 'apply', mode], { encoding: 'utf8', timeout: 45000, windowsHide: true });
            let out = null; try { out = JSON.parse(String(r.stdout || '').trim().split('\n').filter(Boolean).pop()); } catch { /* ignore */ }
            logLine(`send mode -> ${mode}: rc=${r.status} ${JSON.stringify(out || {}).slice(0, 500)} ${String(r.stderr || '').slice(0, 300)}`);
            if (out && out.ok) sendJson(res, 200, { ok: true, mode, detail: out, sendMode: readSendMode() });
            else sendJson(res, 500, { ok: false, error: out?.error || String(r.stderr || r.error || '模式切换失败').slice(0, 500), detail: out });
          } catch (err) { sendJson(res, 500, { ok: false, error: String(err?.message || err) }); }
          return;
        }
        if (method === 'GET' && pathname === `${PREFIX}/attachment`) {
          const mid = url.searchParams.get('mid') || '';
          const rows = Array.isArray(state.messages) ? state.messages : [];
          const m = rows.find((x) => x && x.id === mid);
          if (!m || !m.filePath) {
            sendJson(res, 404, { ok: false, error: '本地文件未找到' });
            return;
          }
          try {
            const st = statSync(m.filePath);
            if (!st.isFile() || st.size <= 0) throw new Error('not a non-empty file');
            const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
            if (String(req.headers['if-none-match'] || '') === etag) {
              res.writeHead(304, { etag, 'cache-control': 'no-store' });
              res.end();
              return;
            }
            const stream = createReadStream(m.filePath);
            stream.once('error', (streamErr) => {
              logLine(`attachment stream failed: ${streamErr?.message || streamErr}`);
              try { res.destroy(streamErr); } catch { /* ignore */ }
            });
            res.writeHead(200, {
              'content-type': attachmentMime(m.filePath),
              'content-length': st.size,
              'cache-control': 'no-store',
              etag,
            });
            stream.pipe(res);
          } catch (err) {
            logLine(`attachment read failed: ${err?.message || err}`);
            sendJson(res, 500, { ok: false, error: '读取本地文件失败' });
          }
          return;
        }
        if (method === 'POST' && pathname === `${PREFIX}/materialize`) {
          let body;
          try { body = await readJsonBody(req); } catch (err) { sendJson(res, 400, { ok: false, error: err?.message || '请求无效' }); return; }
          const mid = typeof body?.mid === 'string' ? body.mid : '';
          const rows = Array.isArray(state.messages) ? state.messages : [];
          const m = rows.find((x) => x && x.id === mid);
          if (!m || m.kind === 'text' || m.system) { sendJson(res, 404, { ok: false, error: '这条不是可下载的非文字消息' }); return; }
          const r = await materializeAttachment(mid);
          sendJson(res, r?.ok ? 200 : 502, r || { ok: false, error: '下载没有返回结果' });
          return;
        }
        if (method === 'POST' && pathname === `${PREFIX}/select`) {
          let body;
          try {
            body = await readJsonBody(req);
          } catch (err) {
            sendJson(res, 400, { ok: false, error: err?.message || '请求无效' });
            return;
          }
          const convId = typeof body?.convId === 'string' ? body.convId : '';
          const known = Array.isArray(state.conversations) ? state.conversations : [];
          if (!convId || (known.length > 0 && !known.some((c) => c.id === convId))) {
            sendJson(res, 400, { ok: false, error: '不在接入名单里' });
            return;
          }
          if (!child || !child.stdin?.writable || state.status === 'offline' || state.status === 'error') {
            sendJson(res, 503, { ok: false, error: state.error || '微信小窗还没连上，请稍等' });
            return;
          }
          try {
            child.stdin.write(`${JSON.stringify({ cmd: 'select', id: randomUUID(), convId, accountId: state.accountId })}\n`);
          } catch (err) {
            sendJson(res, 502, { ok: false, error: `无法写入侧车：${err?.message || err}` });
            return;
          }
          sendJson(res, 200, { ok: true, convId });
          return;
        }
        if (method === 'POST' && pathname === `${PREFIX}/send`) {
          let body;
          try {
            body = await readJsonBody(req);
          } catch (err) {
            sendJson(res, 400, { ok: false, error: err?.message || '请求无效' });
            return;
          }
          const text = typeof body?.text === 'string' ? body.text : '';
          if (!text.trim()) {
            sendJson(res, 400, { ok: false, error: '不能发送空消息' });
            return;
          }
          if (text.length > 8000) {
            sendJson(res, 400, { ok: false, error: '文字太长（最多 8000 字符）' });
            return;
          }
          const convId = typeof body?.convId === 'string' ? body.convId : (state.activeId || '');
          if (state.activeId && convId && convId !== state.activeId) {
            sendJson(res, 409, { ok: false, error: '会话已切换，请确认当前会话后再发送' });
            return;
          }
          const result = await sendText(text, convId, state.accountId);
          sendJson(res, result.ok ? 200 : 502, result);
          return;
        }
        if (method === 'POST' && pathname === `${PREFIX}/account`) {
          let body;
          try { body = await readJsonBody(req); } catch (err) { sendJson(res, 400, { ok: false, error: err?.message || '请求无效' }); return; }
          const accountId = typeof body?.accountId === 'string' ? body.accountId : '';
          if (!accountId) { sendJson(res, 400, { ok: false, error: '缺少账号标识' }); return; }
          const result = await switchAccount(accountId);
          sendJson(res, result.ok ? 200 : 409, { ...result, state: snapshot() });
          return;
        }
        sendJson(res, 404, { ok: false, error: 'not found' });
      } catch (err) {
        logLine(`route failed: ${err?.stack || err}`);
        sendJson(res, 500, { ok: false, error: '微信小窗服务错误' });
      }
    },
  });

  startWorker();
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      disposed = true;
      if (restartTimer) clearTimeout(restartTimer);
      for (const id of [...pending.keys()]) {
        resolvePending(id, { ok: false, confirmed: false, error: '微信小窗正在卸载' });
      }
      for (const [id, p] of [...pendingAccount.entries()]) {
        clearTimeout(p.timer); pendingAccount.delete(id);
        p.resolve({ ok: false, error: '微信小窗正在卸载，账号没有切换' });
      }
      try { offRoute?.(); } catch { /* ignore */ }
      try { child?.stdin?.write(`${JSON.stringify({ cmd: 'shutdown' })}\n`); } catch { /* ignore */ }
      try { child?.kill(); } catch { /* ignore */ }
    }, 'wechat-dock: HTTP routes + Python sidecar');
  }
}
