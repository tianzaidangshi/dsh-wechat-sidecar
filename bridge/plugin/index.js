/**
 * wechat-bridge — 把微信单人群「{{INBOUND_GROUP_NAME}}」接到绑定的 DSH 总控会话（host-only 插件）。
 *
 * 结构：
 *   - WorkerManager：拉起并守护 bridge/worker/wechat_worker.py，JSON 行协议（stdin/stdout）。
 *   - 入站：worker 增量轮询到的新消息 → 顺序 followup 进绑定会话（带【微信群·{{INBOUND_GROUP_NAME}}】来源标记）。
 *   - 出站：监听绑定会话的 session/event；只在该会话 turn/end 正常完成时，把它“最后一条
 *     assistant/message 的可见 text 块”作为最终答复回发微信群（不发 reasoning / tool-call /
 *     中间步骤）。失败/取消只对微信来源的回合给一条克制提示。
 *   - 工具：wechat_send_file（仅绑定 lead 会话可调用；只能发到绑定群；限允许的根目录内文件）、
 *     wechat_bridge_status（只读诊断）。
 *
 * 状态：bridge/state/plugin/state.json（本插件独占）；worker 状态在 bridge/state/worker/。
 * 不修改 profile、不写微信数据库、不重启 DSH。
 */
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { SourceAttributor, CHANNEL } from './source-policy.js'
import { ApprovalInbox } from './approval-inbox.js'

export const name = 'wechat-bridge'

const DEFAULTS = {
  sessionId: '{{LEGACY_DIALOG_SESSION_ID}}',
  groupName: '{{INBOUND_GROUP_NAME}}',
  roomId: '{{INBOUND_ROOM_ID}}',
  // 正式回复/提示发回的群。V2.2 起默认与输入群相同，消息有来有回都在{{INBOUND_GROUP_NAME}}。
  outputGroupName: '{{INBOUND_GROUP_NAME}}',
  outputRoomId: '{{INBOUND_ROOM_ID}}',
  selfWxid: '{{MAIN_WXID}}',
  account: '{{MAIN_DB_ACCOUNT}}',
  pythonExe: '{{PYTHON_EXE}}',
  workerScript: '{{WORKSPACE_ROOT}}\\bridge\\worker\\wechat_worker.py',
  stateDir: '{{WORKSPACE_ROOT}}\\bridge\\state',
  logDir: '{{WORKSPACE_ROOT}}\\bridge\\logs',
  workspaceRoot: '{{WORKSPACE_ROOT}}',
  allowedRoots: ['{{WORKSPACE_ROOT}}'],
  chunkChars: 0, // 0 = 不自动分段；整条最终答复一次提交（仅显式设正数才按旧逻辑分段）
  maxFilesPerCall: 10,
  maxFileMB: 200,
  workerPollSeconds: 1.5,
  sendTimeoutMs: 300000,
  fileSendTimeoutMs: 360000,
  toolTimeoutMs: 900000,
  maxInboundChars: 20000,
  enableTurnMirror: true,
  outputWindowCheckMs: 0, // 旧专用输出窗已停用；主微信镜像直接由 bg_output.py 使用，不再自动重开独立窗
  mainMirrorCheckMs: 60000, // 镜像自愈：先看桌面二；没有再只看一次桌面一；两边都没有视为已退出，不拉起
  approvalEnabled: true, // 正式工具/权限审批先由宿主审批信箱直接发微信；失败/超时交还原生桌面 UI
  approvalDesktopMirrorDelayMs: 3600000, // B/桌面原生待批超过此时长才补发微信；之后桌面与微信并行、先答为准
  approvalNoticeFailoverMs: 30000, // 通知未确认发出时回退原生桌面的等待；不是用户回复超时
  // 对话框代号 → 该代号消息送入的 DSH 会话。新增对话框只在这里加一行；
  // 100 是原来的 10 号主对话（沿用原单会话逻辑），其余代号走 DialogRelay。
  routes: {
    '100': { sessionId: '{{LEGACY_DIALOG_SESSION_ID}}' }, // 10 号主对话
    '110': { sessionId: '{{MAIN_DIALOG_SESSION_ID}}' }, // 11 号主对话（110）；111–118 是它的子对话号
  },
}

function resolveConfig(raw) {
  const c = { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) }
  if (!raw || raw.outputGroupName === undefined) c.outputGroupName = c.groupName
  if (!raw || raw.outputRoomId === undefined) c.outputRoomId = c.roomId
  // 外部对话框登记表（可选）：缺失/损坏时回退内置默认；单条无效只跳过该条。
  try {
    const rf = path.join('{{WORKSPACE_ROOT}}', 'content', 'wechat-dock', 'dialogue-routes.json')
    if (fs.existsSync(rf)) {
      const ext = JSON.parse(fs.readFileSync(rf, 'utf8'))
      if (ext && typeof ext.routes === 'object' && !raw?.routes) {
        const merged = { ...DEFAULTS.routes }
        for (const [code, item] of Object.entries(ext.routes)) {
          if (/^\d{3}$/.test(code) && item && typeof item.sessionId === 'string' && /^session-[A-Za-z0-9-]{8,}$/.test(item.sessionId)) {
            if (item.enabled !== false) merged[code] = { sessionId: item.sessionId }
          }
        }
        c.routes = merged
      }
    }
  } catch { /* fallback to builtin/raw routes */ }
  if (!Array.isArray(c.allowedRoots) || c.allowedRoots.length === 0) c.allowedRoots = [c.workspaceRoot]
  {
    const rawChunk = Number(c.chunkChars)
    c.chunkChars = rawChunk > 0 ? Math.max(300, Math.min(4000, rawChunk)) : 0
  }
  c.maxFilesPerCall = Math.max(1, Math.min(30, Number(c.maxFilesPerCall) || DEFAULTS.maxFilesPerCall))
  c.approvalEnabled = c.approvalEnabled !== false
  c.approvalDesktopMirrorDelayMs = Math.max(10, Math.min(24 * 3600 * 1000, Number(c.approvalDesktopMirrorDelayMs ?? DEFAULTS.approvalDesktopMirrorDelayMs)))
  c.approvalNoticeFailoverMs = Math.max(10, Math.min(24 * 3600 * 1000, Number(c.approvalNoticeFailoverMs ?? DEFAULTS.approvalNoticeFailoverMs)))
  c.maxFileMB = Math.max(1, Number(c.maxFileMB) || DEFAULTS.maxFileMB)
  c.sendTimeoutMs = Math.max(30000, Number(c.sendTimeoutMs) || DEFAULTS.sendTimeoutMs)
  c.fileSendTimeoutMs = Math.max(30000, Number(c.fileSendTimeoutMs) || DEFAULTS.fileSendTimeoutMs)
  c.toolTimeoutMs = Math.max(60000, Number(c.toolTimeoutMs) || DEFAULTS.toolTimeoutMs)
  return c
}

const nowIso = () => new Date().toISOString()
const sha1 = (s) => createHash('sha1').update(String(s), 'utf8').digest('hex')
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp'])

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o)
    for (const v of Object.values(o)) deepFreeze(v)
  }
  return o
}

function atomicWriteJson(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1), 'utf8')
  fs.renameSync(tmp, file)
}

function formatWechatTime(sec) {
  if (!sec) return '时间未知'
  try {
    return new Date(Number(sec) * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
  } catch {
    return String(sec)
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

/** 把长答复切成适合微信单条发送的几段；只在换行处切，并加 (i/n) 前缀。token 不被改动。 */
function chunkText(text, max) {
  const t = String(text ?? '').replace(/\r\n/g, '\n').trim()
  if (!t) return []
  if (t.length <= max) return [t]
  const parts = []
  let rest = t
  let guard = 0
  while (rest.length > max && guard++ < 50) {
    let cut = rest.lastIndexOf('\n\n', max)
    if (cut < Math.floor(max * 0.45)) cut = rest.lastIndexOf('\n', max)
    if (cut < Math.floor(max * 0.45)) cut = max
    // 不要从代理对中间切开
    const code = rest.charCodeAt(cut - 1)
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1
    if (cut <= 0) cut = max
    parts.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest.trim()) parts.push(rest.trim())
  const n = parts.length
  if (n <= 1) return parts
  return parts.map((p, i) => `（${i + 1}/${n}）\n${p}`)
}

/**
 * 微信入口接受的头：A100 / B100 + 换行 + 正文；小窗输入 D01（两位会话位号 01={{INBOUND_GROUP_NAME}}）+ 换行 + 正文。
 * A = 最终答复发回绑定的微信输出群（V2.2 默认与输入同为「{{INBOUND_GROUP_NAME}}」）；B = 只在 DSH 回复；D = 小窗交给当前会话的用户输入，只在 DSH 回复。
 */
function parseInboundCode(text, allowedCodes = ['100']) {
  const t = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const nl = t.indexOf('\n')
  if (nl < 0) return null
  const header = t.slice(0, nl)
  const m = /^([AB])(\d{1,4})$/.exec(header)
  const num = m ? parseInt(m[2], 10) : 0
  const rawCode = num >= 1 && num <= 9999 ? String(num) : ''
  const allowedNumeric = (allowedCodes || []).map(normalizeDialogCode).filter(Boolean)
  if (!m || !rawCode || (allowedCodes !== null && !allowedNumeric.includes(rawCode))) {
    // 小窗特权输入：D + 两位会话位号（01 {{INBOUND_GROUP_NAME}}，08 {{MAIN_DISPLAY_NAME}} ...）。本桥绑定{{INBOUND_GROUP_NAME}}，只接受 D01。
    if (header === 'D01') {
      const dcontent = t.slice(nl + 1).trim()
      return dcontent ? { flag: 'D', code: '01', content: dcontent } : null
    }
    return null
  }
  const content = t.slice(nl + 1).trim()
  return content ? { flag: m[1], code: rawCode, content } : null
}

/** 十进制代号统一成无前导零字符串；只接受 1..9999，0/0000 保留。 */
function normalizeDialogCode(value) {
  const s = String(value ?? '').trim()
  if (!/^\d{1,4}$/.test(s)) return null
  const n = parseInt(s, 10)
  return n >= 1 && n <= 9999 ? String(n) : null
}

/** C 后的数字按同一套归一化比较；代码只校验，不改模型写下的原文。 */
function matchesReplyCode(text, routeCode) {
  const code = normalizeDialogCode(routeCode)
  if (!code) return false
  const t = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const m = /^C(\d{1,4})\n/.exec(t)
  return !!m && normalizeDialogCode(m[1]) === code
}

function dialogBaseTitle(title) {
  const t = String(title ?? '').replace(/（\d{1,4}）\s*$/, '').trim()
  return t || '未命名对话'
}

function displayDialogTitle(base, code) {
  return `${dialogBaseTitle(base)}（${normalizeDialogCode(code)}）`
}

/** 估算 DSH 左侧栏 14px 标题宽度；尾插编号会被省略号吃掉时，改把编号放前面。 */
function estimatedTitleWidth(text) {
  let total = 0
  for (const ch of String(text ?? '')) {
    const cp = ch.codePointAt(0)
    if (cp === 0xfe0e || cp === 0xfe0f || cp === 0x200d) continue
    if (ch === ' ') total += 3.8
    else if (cp < 128) {
      if (/[ilI.,:;'|!]/.test(ch)) total += 3.8
      else if (/[mwMW]/.test(ch)) total += 12.5
      else if (/[A-Z]/.test(ch)) total += 9.2
      else if (/[0-9]/.test(ch)) total += 8.0
      else if (ch === '-') total += 4.8
      else total += 7.4
    } else if (cp >= 0x1f000) total += 15
    else total += 14
  }
  return total
}

/** 只有顶层人类对话有对外号；分叉是新的顶层；子代理/侧会话永不发号。 */
function isHumanTopLevelSession(session) {
  const id = String(session?.id || '')
  const h = session?.header || {}
  if (!/^session-[A-Za-z0-9-]+$/.test(id)) return false
  if (h.origin !== undefined && h.origin !== 'rewind') return false
  if (h.delegationDepth !== undefined && Number(h.delegationDepth) !== 0) return false
  return Number(h.delegationDepth ?? 0) === 0
}

function validRegistryDoc(d) {
  if (!d || typeof d !== 'object' || d.schema !== 4 || !Number.isInteger(d.revision) || d.revision < 0) return false
  if (!d.dialogs || typeof d.dialogs !== 'object' || Array.isArray(d.dialogs)) return false
  if (!d.tombstones || typeof d.tombstones !== 'object' || Array.isArray(d.tombstones)) return false
  if (!d.accounts || typeof d.accounts !== 'object' || Array.isArray(d.accounts)) return false
  if (!d.conversations || typeof d.conversations !== 'object' || Array.isArray(d.conversations)) return false
  const sessions = new Set()
  for (const [key, rec] of Object.entries(d.dialogs)) {
    const code = normalizeDialogCode(key)
    if (!code || code !== key || !rec || normalizeDialogCode(rec.code) !== key) return false
    if (!/^session-[A-Za-z0-9-]+$/.test(String(rec.sessionId || '')) || sessions.has(rec.sessionId)) return false
    if (!['active', 'archived', 'deleted'].includes(rec.status) || typeof rec.titleBase !== 'string') return false
    sessions.add(rec.sessionId)
  }
  for (const [key, t] of Object.entries(d.tombstones)) {
    if (!d.dialogs[key] || d.dialogs[key].status !== 'deleted' || t.sessionId !== d.dialogs[key].sessionId) return false
  }
  return true
}

function xmlUnescape(s) {
  return String(s || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
}

function attachmentTitle(content) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(content || ''))
  if (!m) return ''
  let t = m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  t = xmlUnescape(t.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
  return t.length > 200 ? `${t.slice(0, 200)}…` : t
}

function describeAttachment(a) {
  const typ = String(a?.type || '非文字消息')
  if (typ === '图片') return '[图片]'
  if (typ === '视频') return '[视频]'
  if (typ === '语音') return '[语音]'
  if (typ.includes('文件') || typ.includes('链接') || typ.includes('卡片')) {
    const title = attachmentTitle(a?.content)
    return title ? `[${typ}] ${title}` : `[${typ}]（标题未能读出，已暂存）`
  }
  return `[${typ}]`
}

function emptyState(sessionId) {
  return {
    version: 1,
    sessionId,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    lastEventSeq: null,
    baselineAt: null,
    currentTurn: null,
    queue: [],
    pendingMedia: [],
    seenInbound: {},
    msgIndex: {},
    // 桥注入过的微信 msgId（持久保留，供来源归属在 seenInbound 滚动裁剪后仍能判定旧消息；最多 5000 条）
    wechatMsgIds: [],
    activeTurns: {},
    finishedTurns: {},
    repliedTurns: {},
    outbox: [],
    stats: { injected: 0, repliesSent: 0, notices: 0, failedSends: 0 },
  }
}

// ---------------------------------------------------------------------------
// Worker manager
// ---------------------------------------------------------------------------
class WorkerManager {
  constructor(opts) {
    this.opts = opts // { config, log, onInbound, onReady, onDisconnect }
    this.child = null
    this.connected = false
    this.readyInfo = null
    this.lastReadyAt = null
    this.spawnedAt = 0
    this.restarts = 0
    this.restartTimer = null
    this.restartDelay = 2000
    this.pending = new Map()
    this.disposed = false
    this.outputWindowLast = null
    this.checkingOutputWindow = false
    this.mainMirrorLast = null
    this.checkingMainMirror = false
    this.lastExit = null
    this.seq = 0
    this.stderrBytes = 0
  }

  start() { this.spawn() }

  scheduleRestart(reason) {
    if (this.disposed || this.restartTimer) return
    const delay = this.restartDelay
    this.restartDelay = Math.min(15000, Math.floor(this.restartDelay * 1.7))
    this.opts.log(`worker respawn scheduled in ${delay}ms (${reason})`)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (!this.disposed) this.spawn()
    }, delay)
    try { this.restartTimer.unref?.() } catch { /* ignore */ }
  }

  spawn() {
    if (this.disposed) return
    if (this.child && this.child.exitCode === null) return
    const c = this.opts.config
    const args = [
      c.workerScript,
      '--room', c.roomId,
      '--group', c.groupName,
      '--state-dir', path.join(c.stateDir, 'worker'),
      '--log-dir', c.logDir,
      '--account', c.account,
      '--expect-self', c.selfWxid,
      '--poll-interval', String(c.workerPollSeconds),
    ]
    this.spawnedAt = Date.now()
    this.connected = false
    this.readyInfo = null
    let child
    try {
      child = spawn(c.pythonExe, args, {
        cwd: c.workspaceRoot,
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (e) {
      this.opts.log(`worker spawn threw: ${e?.message || e}`)
      this.scheduleRestart('spawn-threw')
      return
    }
    this.child = child
    this.opts.log(`worker spawned pid=${child.pid} script=${c.workerScript}`)

    const rl = readline.createInterface({ input: child.stdout })
    rl.on('line', (line) => this.handleLine(line))
    rl.on('error', (e) => this.opts.log(`worker stdout readline error: ${e?.message || e}`))

    let stderrLog = null
    try {
      stderrLog = fs.createWriteStream(path.join(c.logDir, 'worker-stderr.log'), { flags: 'a', encoding: 'utf8' })
    } catch (e) {
      this.opts.log(`cannot open worker-stderr.log: ${e?.message || e}`)
    }
    child.stderr.on('data', (chunk) => {
      try {
        if (stderrLog) stderrLog.write(chunk)
        this.stderrBytes += chunk.length
      } catch { /* ignore */ }
    })
    child.stdin.on('error', (e) => this.opts.log(`worker stdin error: ${e?.message || e}`))
    child.on('error', (e) => {
      this.opts.log(`worker process error: ${e?.message || e}`)
      try { child.kill() } catch { /* ignore */ }
    })
    child.on('exit', (code, signal) => {
      this.lastExit = { code, signal, at: nowIso() }
      const wasConnected = this.connected
      this.connected = false
      this.readyInfo = null
      try { stderrLog?.end() } catch { /* ignore */ }
      this.rejectAllPending(`worker exited (code=${code}, signal=${signal})`)
      this.opts.log(`worker exited pid=${child.pid} code=${code} signal=${signal}`)
      if (this.child === child) this.child = null
      if (wasConnected) {
        try { this.opts.onDisconnect?.() } catch { /* ignore */ }
      }
      this.scheduleRestart('exit')
    })
  }

  handleLine(line) {
    const s = String(line || '').trim()
    if (!s) return
    let msg
    try {
      msg = JSON.parse(s)
    } catch {
      this.opts.log(`worker non-JSON stdout line: ${s.slice(0, 200)}`)
      return
    }
    if (!msg || typeof msg !== 'object') return
    switch (msg.type) {
      case 'ready': {
        this.connected = true
        this.readyInfo = msg
        this.lastReadyAt = nowIso()
        this.restartDelay = 2000
        this.opts.log(`worker READY pid=${msg.pid} cursor=${msg.cursor_seq} pending=${msg.pending_inbound}`)
        try { this.opts.onReady?.(msg) } catch (e) { this.opts.log(`onReady failed: ${e?.stack || e}`) }
        break
      }
      case 'inbound': {
        try { this.opts.onInbound?.(msg) } catch (e) { this.opts.log(`onInbound failed: ${e?.stack || e}`) }
        break
      }
      case 'result': {
        const p = this.pending.get(msg.id)
        if (!p) {
          // ack 没有 pending；忽略即可
          break
        }
        this.pending.delete(msg.id)
        if (p.timer) clearTimeout(p.timer)
        p.resolve(msg)
        break
      }
      case 'warning': {
        this.opts.log(`worker WARNING ${msg.code}: ${String(msg.message || '').slice(0, 300)}`)
        break
      }
      case 'fatal': {
        this.opts.log(`worker FATAL: ${String(msg.error || '').slice(0, 300)}`)
        break
      }
      default:
        this.opts.log(`worker unknown message type: ${msg.type}`)
    }
  }

  rejectAllPending(reason) {
    for (const [id, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer)
      p.reject(new Error(reason))
      this.pending.delete(id)
    }
  }

  sendRaw(obj) {
    const child = this.child
    if (!child || child.exitCode !== null || !child.stdin.writable) {
      throw new Error('worker-not-connected')
    }
    child.stdin.write(JSON.stringify(obj) + '\n')
  }

  /** 发命令并等 result；用于 send_text/send_* 与 status。 */
  command(cmd, timeoutMs = 30000) {
    if (!this.connected) return Promise.reject(new Error('worker-not-connected'))
    const id = `c${++this.seq}-${Date.now().toString(36)}`
    const payload = { ...cmd, id }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`worker-command-timeout after ${timeoutMs}ms (cmd=${cmd.cmd})`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.sendRaw(payload)
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(e)
      }
    })
  }

  /** 不等待回执的轻量命令（ack）。 */
  notify(cmd) {
    if (!this.connected) return
    try { this.sendRaw(cmd) } catch { /* worker 重启中；ack 会在重连后再发/重投 */ }
  }

  dispose() {
    this.disposed = true
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null }
    this.rejectAllPending('plugin disposed')
    const child = this.child
    this.child = null
    this.connected = false
    if (child && child.exitCode === null) {
      try { child.stdin.write(JSON.stringify({ id: 'shutdown', cmd: 'shutdown' }) + '\n') } catch { /* ignore */ }
      try { child.stdin.end() } catch { /* ignore */ }
      setTimeout(() => { try { if (child.exitCode === null) child.kill() } catch { /* ignore */ } }, 1500).unref?.()
    }
  }
}

// ---------------------------------------------------------------------------
// Bridge
// ---------------------------------------------------------------------------
class Bridge {
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    this.disposed = false
    this.offEvent = null
    this.timers = []
    this.stateFile = path.join(config.stateDir, 'plugin', 'state.json')
    this.logFile = path.join(config.logDir, 'plugin.log')
    this.relays = new Map()
    this.registryPath = path.join(config.workspaceRoot || '{{WORKSPACE_ROOT}}', 'state', 'registry', 'dialog-registry.json')
    this.registryCli = path.resolve(path.dirname(config.workerScript), '..', '..', 'wechat-dock', 'code_registry_cli.py')
    this.registryDoc = null
    this.registryError = ''
    this.registryLogged = ''
    this.mainCode = null
    this.mainStatus = 'missing'
    this.registryOps = Promise.resolve()
    this.titleTimers = new Map()
    this.titleInFlight = new Set()
    this.titleWriting = new Set()
    this.titleAttempts = new Map()
    this.titleWaitLive = new Set()
    this.titleSessions = new Map()
    this.titleMissingLogged = new Set()
    this.lastPurgeAt = 0
    this.approvalInbox = null
    this.state = null
    this.worker = null
    this.workerStatusCache = null
    this.pumpingInbound = false
    this.pumpingOutbox = false
    this.pumpingOutboxAgain = false
    this.reconcilingOutbox = false
    this.lastOutboxReconcileAt = 0
    this.holdingEvents = false
    this.heldEvents = []
    this.pendingMsgKeys = new Map() // msgId -> wechat key（followup 同步派发事件时用）
    this.attributor = null // 来源归属（见 source-policy.js）
    this.attributorSeeded = false
    this.wechatMsgIdSet = new Set()
    this.voidedMsgIdSet = new Set()
  }

  // ------------------------------------------------------------------- logging
  log(msg) {
    const line = `${new Date().toISOString()} [wechat-bridge] ${msg}`
    try {
      try {
        const st = fs.statSync(this.logFile)
        if (st.size > 4 * 1024 * 1024) fs.renameSync(this.logFile, this.logFile + '.1')
      } catch { /* no file yet */ }
      fs.appendFileSync(this.logFile, line + '\n', 'utf8')
    } catch { /* ignore */ }
    try { this.ctx?.logger?.info?.(line) } catch { /* ignore */ }
  }

  // --------------------------------------------------------------------- state
  loadState() {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true })
    fs.mkdirSync(this.config.logDir, { recursive: true })
    let st = null
    if (fs.existsSync(this.stateFile)) {
      try {
        st = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'))
      } catch (e) {
        const bad = `${this.stateFile}.corrupt-${Date.now()}`
        try { fs.renameSync(this.stateFile, bad) } catch { /* ignore */ }
        this.log(`state file corrupt (${e?.message || e}); moved to ${bad}; starting fresh`)
      }
    }
    if (!st || typeof st !== 'object') st = emptyState(this.config.sessionId)
    if (st.sessionId !== this.config.sessionId) {
      const old = `${this.stateFile}.other-session-${Date.now()}`
      try { fs.copyFileSync(this.stateFile, old) } catch { /* ignore */ }
      this.log(`state sessionId mismatch (${st.sessionId}) -> starting fresh for ${this.config.sessionId}; old copied to ${old}`)
      st = emptyState(this.config.sessionId)
    }
    for (const [k, v] of Object.entries(emptyState(this.config.sessionId))) {
      if (st[k] === undefined) st[k] = v
    }
    if (!st.stats || typeof st.stats !== 'object') st.stats = {}
    if (!Array.isArray(st.pendingMedia)) st.pendingMedia = []
    // 迁移：老状态没有 wechatMsgIds，用 msgIndex（msgId -> 微信 key）补齐历史微信 msgId 台账。
    if (!Array.isArray(st.wechatMsgIds)) st.wechatMsgIds = []
    {
      const seen = new Set(st.wechatMsgIds)
      for (const msgId of Object.keys(st.msgIndex || {})) {
        if (msgId && !seen.has(msgId)) {
          st.wechatMsgIds.push(msgId)
          seen.add(msgId)
        }
      }
      if (st.wechatMsgIds.length > 5000) st.wechatMsgIds = st.wechatMsgIds.slice(-5000)
    }
    this.state = st
    this.log(`state loaded: lastEventSeq=${st.lastEventSeq} queue=${st.queue.length} outbox=${st.outbox.length} seen=${Object.keys(st.seenInbound).length} wechatMsgIds=${st.wechatMsgIds.length}`)
  }

  saveState() {
    if (!this.state || this.disposed) return
    try {
      this.state.updatedAt = nowIso()
      atomicWriteJson(this.stateFile, this.state)
    } catch (e) {
      this.log(`saveState failed: ${e?.message || e}`)
    }
  }

  trimState() {
    const st = this.state
    // seenInbound / msgIndex cap
    const keys = Object.keys(st.seenInbound)
    if (keys.length > 800) {
      for (const k of keys.slice(0, keys.length - 800)) {
        const info = st.seenInbound[k]
        if (info?.msgId) delete st.msgIndex[info.msgId]
        delete st.seenInbound[k]
      }
    }
    // finishedTurns / repliedTurns cap
    const ft = Object.keys(st.finishedTurns)
    if (ft.length > 100) for (const k of ft.slice(0, ft.length - 100)) delete st.finishedTurns[k]
    const rt = Object.keys(st.repliedTurns)
    if (rt.length > 200) for (const k of rt.slice(0, rt.length - 200)) delete st.repliedTurns[k]
    if (Array.isArray(st.wechatMsgIds) && st.wechatMsgIds.length > 5000) {
      st.wechatMsgIds = st.wechatMsgIds.slice(-5000)
    }
    // outbox: 保留全部 pending/sending + 最近 80 sent/failed
    const terminal = st.outbox.filter((e) => e.state === 'sent' || e.state === 'failed')
    if (terminal.length > 120) {
      const drop = new Set(terminal.slice(0, terminal.length - 120).map((e) => e.id))
      st.outbox = st.outbox.filter((e) => !drop.has(e.id))
    }
  }

  // ------------------------------------------------------------------- lifecycle
  start() {
    this.loadState()
    this.initAttributor()
    this.loadDynamicDialogRoutes()
    this.worker = new WorkerManager({
      config: this.config,
      log: (m) => this.log(m),
      onInbound: (msg) => this.onInbound(msg),
      onReady: (info) => this.onWorkerReady(info),
      onDisconnect: () => this.onWorkerDisconnect(),
    })
    this.approvalInbox = new ApprovalInbox(this)
    this.approvalInbox.start()
    // 会话事件监听（root 级：过滤绑定 sessionId）
    try {
      const off = this.ctx.on('session/event', (session, event) => this.onSessionEvent(session, event))
      this.offEvent = typeof off === 'function' ? off : null
    } catch (e) {
      this.log(`ctx.on(session/event) failed: ${e?.stack || e}`)
    }
    // 工具注册
    this.registerTools()
    // 生命周期清理
    try {
      this.ctx.effect(() => () => this.dispose(), 'wechat-bridge: worker + state + listeners')
    } catch (e) {
      this.log(`ctx.effect(dispose) failed: ${e?.message || e}`)
    }
    // 定时器：outbox 重试 + worker 看门狗
    const t1 = setInterval(() => { this.pumpOutbox(); this.watchdog(); this.reconcileSendingOutbox() }, 4000)
    t1.unref?.()
    this.timers.push(t1)
    // 启动 worker
    this.worker.start()
    if (Number(this.config.outputWindowCheckMs) > 0) {
      const t2 = setInterval(() => { this.checkOutputWindow('periodic') }, Math.max(30000, Number(this.config.outputWindowCheckMs)))
      t2.unref?.()
      this.timers.push(t2)
      const t3 = setTimeout(() => { this.checkOutputWindow('startup') }, 1000)
      t3.unref?.()
      this.timers.push(t3)
    }
    const t4 = setInterval(() => { this.checkMainMirror('periodic') }, Math.max(15000, Number(this.config.mainMirrorCheckMs) || 60000))
    t4.unref?.()
    this.timers.push(t4)
    const t5 = setTimeout(() => { this.checkMainMirror('startup') }, 1200)
    t5.unref?.()
    this.timers.push(t5)
    const t6 = setInterval(() => { this.loadDynamicDialogRoutes('poll'); this.maybePurgeTombstones() }, 1000)
    t6.unref?.()
    this.timers.push(t6)
    // 尽早为活跃会话拍基线（或补处理插件离线期间错过的 turn/end）
    setTimeout(() => this.initSessionTracking(), 30).unref?.()
    this.log(`wechat-bridge started: session=${this.config.sessionId} room=${this.config.roomId} group=${this.config.groupName}`)
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.log('wechat-bridge disposing...')
    try { this.approvalInbox?.dispose() } catch (e) { this.log(`approval inbox dispose failed: ${e?.message || e}`) }
    for (const t of this.timers) { try { clearInterval(t) } catch { /* ignore */ } }
    this.timers = []
    for (const t of this.titleTimers.values()) { try { clearTimeout(t) } catch { /* ignore */ } }
    this.titleTimers.clear()
    try { this.offEvent?.() } catch { /* ignore */ }
    try { this.worker?.dispose() } catch { /* ignore */ }
    for (const relay of this.relays?.values() || []) { try { relay.dispose() } catch { /* ignore */ } }
    try { this.saveState() } catch { /* ignore */ }
    this.log('wechat-bridge disposed')
  }

  watchdog() {
    if (this.disposed || !this.worker) return
    const w = this.worker
    if (w.connected) return
    if (w.child && w.child.exitCode === null) {
      // 已启动但长时间没 ready → 杀掉重来
      if (w.spawnedAt && Date.now() - w.spawnedAt > 90000) {
        this.log('worker watchdog: no ready for 90s -> kill and respawn')
        try { w.child.kill() } catch { /* ignore */ }
      }
      return
    }
    // 没有存活子进程且没有排期的重启 → 立刻排一次
    if (!w.restartTimer) w.scheduleRestart('watchdog')
  }

  /**
   * 有 outbox 条目停在 sending 时，定期向 worker 的出站台账对账。
   * 背景：worker 发送可能慢于 sendTimeoutMs（实测 worker 重启后首次 UIA 初始化可拖到数分钟）。
   * 超时后条目仍保持 sending（不重发，避免重复）；一旦 worker 台账 confirmed 就转 sent，
   * failed/unverified 则转 failed。期间 pumpOutbox 不会越过队头的 sending 发后面的回复。
   */
  reconcileSendingOutbox() {
    if (this.disposed || this.reconcilingOutbox || !this.worker?.connected) return
    if (!this.state?.outbox?.some((e) => e.state === 'sending')) return
    const now = Date.now()
    if (now - this.lastOutboxReconcileAt < 3000) return
    this.lastOutboxReconcileAt = now
    this.runOutboxReconcile()
  }

  runOutboxReconcile() {
    if (this.reconcilingOutbox) return Promise.resolve()
    this.reconcilingOutbox = true
    return this.reconcileOutboxWithWorker()
      .catch((e) => this.log(`reconcile outbox failed: ${e?.message || e}`))
      .finally(() => {
        this.reconcilingOutbox = false
        this.schedulePumpOutbox()
      })
  }

  // ------------------------------------------------------------- source policy
  /** 用状态里的微信 msgId / 作废 msgId 台账初始化来源归属器（状态在 loadState 里先补齐）。 */
  initAttributor() {
    const st = this.state || {}
    const wechat = new Set()
    for (const id of Array.isArray(st.wechatMsgIds) ? st.wechatMsgIds : []) if (id) wechat.add(String(id))
    for (const id of Object.keys(st.msgIndex || {})) if (id) wechat.add(String(id))
    for (const info of Object.values(st.seenInbound || {})) {
      if (info?.msgId && info.state !== 'voided' && info.state !== 'failed') wechat.add(String(info.msgId))
    }
    const voided = new Set()
    for (const info of Object.values(st.seenInbound || {})) {
      if (info?.state === 'voided' && info?.msgId) voided.add(String(info.msgId))
    }
    for (const v of Array.isArray(st.voidedInbound) ? st.voidedInbound : []) if (v?.msgId) voided.add(String(v.msgId))
    this.wechatMsgIdSet = wechat
    this.voidedMsgIdSet = voided
    this.attributor = new SourceAttributor({ wechatMsgIds: wechat, voidedMsgIds: voided })
    this.attributorSeeded = false
  }

  /** 记录一条桥注入的微信 msgId（用于来源归属 + 持久台账；独立于会滚动裁剪的 seenInbound）。 */
  rememberWechatMsgId(msgId) {
    if (!msgId) return
    if (this.wechatMsgIdSet) this.wechatMsgIdSet.add(msgId)
    this.attributor?.rememberWechat(msgId)
    const st = this.state
    if (st) {
      if (!Array.isArray(st.wechatMsgIds)) st.wechatMsgIds = []
      if (!st.wechatMsgIds.includes(msgId)) st.wechatMsgIds.push(msgId)
      if (st.wechatMsgIds.length > 5000) st.wechatMsgIds = st.wechatMsgIds.slice(-5000)
    }
  }

  /**
   * 用会话完整事件历史把来源归属器 seed 到 state.lastEventSeq（含子级 catalog、job、goal、
   * 派活记录等）；只读事件、不产生任何回复/注入。之后 seq > lastEventSeq 的事件由 live/catch-up 喂入。
   */
  seedAttribution(agent) {
    if (this.attributorSeeded || !this.attributor) return
    this.attributorSeeded = true
    try {
      const raw = typeof agent?.session?.snapshotEvents === 'function' ? (agent.session.snapshotEvents() || []) : []
      const evs = raw.filter((ev) => ev && typeof ev.seq === 'number').slice().sort((a, b) => a.seq - b.seq)
      const cutoff = typeof this.state.lastEventSeq === 'number' ? this.state.lastEventSeq : -1
      let n = 0
      for (const ev of evs) {
        if (ev.seq > cutoff) break
        this.attributor.ingest(ev)
        n++
      }
      this.log(`attribution seeded: ${n} historical event(s) <= seq ${cutoff} (children=${this.attributor.children.size} turns=${this.attributor.turns.size} jobs=${this.attributor.jobs.size} goals=${this.attributor.goals.size})`)
    } catch (e) {
      this.log(`attribution seed failed: ${e?.message || e}`)
    }
  }

  // --------------------------------------------------------------- session sync
  initSessionTracking() {
    if (this.disposed) return
    let agent
    try {
      // 注意：Cordis 里直接读 ctx.agents 需要 inject 声明；本插件不声明硬依赖，统一走 ctx.get() 软读。
      agent = this.ctx?.get?.('agents')?.get?.(this.config.sessionId)
    } catch (e) {
      this.log(`agents.get failed: ${e?.message || e}`)
    }
    if (!agent) {
      this.log('initSessionTracking: bound session has no live agent yet; baseline/catch-up deferred until first inbound')
      return
    }
    try {
      this.syncAgentSession(agent, 'startup')
    } catch (e) {
      this.log(`initSessionTracking sync failed: ${e?.stack || e}`)
    }
  }

  /** 为绑定 agent 拍基线（首次）或补处理 missed events（插件重载/恢复后）。同步完成。 */
  syncAgentSession(agent, why) {
    const session = agent?.session
    if (!session) {
      this.log(`syncAgentSession(${why}): agent has no session object`)
      return
    }
    const nextSeq = Number(session.seq)
    if (this.state.lastEventSeq === null || typeof this.state.lastEventSeq !== 'number') {
      const base = Number.isFinite(nextSeq) ? Math.max(-1, nextSeq - 1) : -1
      this.state.lastEventSeq = base
      this.state.baselineAt = nowIso()
      this.saveState()
      this.log(`baseline set (${why}) at lastEventSeq=${base} (session.seq=${nextSeq}); older history will NOT be replayed`)
      this.seedAttribution(agent)
      return
    }
    this.seedAttribution(agent)
    if (Number.isFinite(nextSeq) && this.state.lastEventSeq < nextSeq - 1 && typeof session.snapshotEvents === 'function') {
      let events = []
      try { events = session.snapshotEvents() || [] } catch (e) { this.log(`snapshotEvents failed: ${e?.message || e}`) }
      let n = 0
      const ordered = events.filter((ev) => ev && typeof ev.seq === 'number').slice().sort((a, b) => a.seq - b.seq)
      for (const ev of ordered) {
        if (typeof ev?.seq !== 'number') continue
        if (ev.seq <= this.state.lastEventSeq) continue
        this.processEvent(ev, 'catch-up')
        this.state.lastEventSeq = ev.seq
        n++
      }
      if (n > 0) {
        this.saveState()
        this.log(`catch-up(${why}): processed ${n} missed event(s) up to seq ${this.state.lastEventSeq}`)
        this.schedulePumpOutbox()
      }
    }
  }

  async ensureAgent() {
    const id = this.config.sessionId
    const agents = this.ctx?.get?.('agents')
    let agent = agents?.get?.(id)
    if (agent) {
      this.syncAgentSession(agent, 'live')
      return agent
    }
    this.log('bound session has no live agent; resolving/resuming via sessionController ...')
    this.holdingEvents = true
    try {
      const sc = this.ctx?.get?.('sessionController')
      if (sc && typeof sc.resolveAgent === 'function') {
        const res = await sc.resolveAgent(id)
        if (res?.agent) {
          agent = res.agent
        } else {
          throw new Error(`sessionController.resolveAgent failed: ${JSON.stringify(res?.error ?? res).slice(0, 300)}`)
        }
      } else if (agents?.resume) {
        const handle = await agents.resume({ resumeSessionId: id })
        agent = handle.agent
      } else {
        throw new Error('agents/sessionController service unavailable')
      }
      this.syncAgentSession(agent, 'resume')
      return agent
    } finally {
      this.holdingEvents = false
      this.releaseHeldEvents()
    }
  }

  releaseHeldEvents() {
    if (!this.heldEvents.length) return
    const evs = this.heldEvents.splice(0).sort((a, b) => (a.event?.seq ?? 0) - (b.event?.seq ?? 0))
    for (const { session, event } of evs) this.onSessionEvent(session, event, true)
  }

  // -------------------------------------------------------------- session events
  onSessionEvent(session, event, fromHeld = false) {
    if (this.disposed) return
    try { this.approvalInbox?.onSessionEvent(session, event) } catch (e) { this.log(`approval audit observe failed: ${e?.message || e}`) }
    try { this.observeDialogNaming(session, event) } catch (e) { this.log(`auto-register observe failed: ${e?.message || e}`) }
    for (const relay of this.relays?.values() || []) {
      try { relay.onSessionEvent(session, event) } catch (e) { this.log(`relay event ${event?.type}#${event?.seq} failed: ${e?.stack || e}`) }
    }
    if (!session || session.id !== this.config.sessionId) return
    if (!event || typeof event.seq !== 'number') return
    if (this.state.lastEventSeq === null || typeof this.state.lastEventSeq !== 'number') return
    if (this.holdingEvents && !fromHeld) {
      this.heldEvents.push({ session, event })
      return
    }
    if (event.seq <= this.state.lastEventSeq) return
    try {
      this.processEvent(event, 'live')
    } catch (e) {
      this.log(`processEvent(${event.type}#${event.seq}) failed: ${e?.stack || e}`)
    }
    this.state.lastEventSeq = event.seq
    this.saveState()
  }

  /** 审批来源只看本轮真实入站归属：绑定微信的 A 正式请求才走微信主路线；B、旧小窗 dsh-only、桌面UI均先原生。 */
  approvalOriginFor(sessionId) {
    let st = null
    if (sessionId === this.config.sessionId) st = this.state
    else {
      const relay = [...(this.relays?.values() || [])].find((r) => r.sessionId === sessionId && !r.disposed)
      if (!relay?.state) return 'desktop-only'
      st = relay.state
    }
    const active = Object.values(st?.activeTurns || {})
    if (!active.length) return 'desktop-only'
    active.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')))
    const t = active.find((x) => String(x.turn) === String(st.currentTurn)) || active[0]
    return (Array.isArray(t.keys) && t.keys.length > 0 && !t.noWechatReply) ? 'wechat-a' : 'desktop-only'
  }

  msgIdFor(key) {
    return `wx-${sha1(key).slice(0, 24)}`
  }

  /** 登记表是运行态路由唯一真值；这里只读快照，所有写入走带文件锁的登记器。 */
  loadDynamicDialogRoutes(reason = 'poll') {
    if (this.disposed) return false
    let doc
    try {
      doc = JSON.parse(fs.readFileSync(this.registryPath, 'utf8'))
      if (!validRegistryDoc(doc)) throw new Error('schema/编号/会话绑定校验失败')
    } catch (e) {
      this.registryError = String(e?.message || e)
      if (this.registryLogged !== this.registryError) {
        this.registryError && this.log(`REGISTRY frozen: ${this.registryError}; new allocation/rename paused, existing routes kept`)
        this.registryLogged = this.registryError
      }
      return false
    }
    if (this.registryLogged) this.log('REGISTRY readable again; dynamic routing resumed from validated snapshot')
    this.registryError = ''
    this.registryLogged = ''
    this.registryDoc = doc
    const entries = Object.entries(doc.dialogs)
    const active = entries.filter(([, rec]) => rec.status === 'active')
    const routes = {}
    let mainActive = false
    for (const [code, rec] of active) {
      routes[code] = { sessionId: rec.sessionId }
      if (rec.sessionId === this.config.sessionId) { this.mainCode = code; this.mainStatus = 'active'; mainActive = true }
    }
    if (!mainActive) {
      const rec = entries.map(([, r]) => r).find((r) => r.sessionId === this.config.sessionId)
      this.mainCode = rec ? String(rec.code) : null
      this.mainStatus = rec ? rec.status : 'missing'
    }
    const bySession = new Map([...this.relays.values()].filter((r) => !r.disposed).map((r) => [r.sessionId, r]))
    const kept = new Set()
    for (const [code, rec] of active) {
      if (rec.sessionId === this.config.sessionId) continue
      let relay = bySession.get(rec.sessionId)
      if (relay) {
        if (relay.code !== code) {
          const old = relay.code
          if (this.relays.get(old) === relay) this.relays.delete(old)
          relay.setCode(code)
          this.log(`DIALOG RENAMED ${old} -> ${code} session=${rec.sessionId} (same relay/state/history)`)
        }
        this.relays.set(code, relay)
      } else {
        relay = new DialogRelay(this, { code, sessionId: rec.sessionId })
        this.relays.set(code, relay)
        relay.start()
        this.log(`DIALOG ROUTE + ${code} -> ${rec.sessionId}`)
      }
      kept.add(rec.sessionId)
    }
    for (const [code, relay] of [...this.relays.entries()]) {
      if (kept.has(relay.sessionId) && !relay.disposed) continue
      this.relays.delete(code)
      const rec = entries.map(([, r]) => r).find((r) => r.sessionId === relay.sessionId)
      relay.retire(rec?.status || 'missing')
    }
    this.config.routes = routes
    // 标题回执失败/进程重启后补写；失败不挡路由。
    for (const [code, rec] of active) {
      if (rec.titleStatus !== 'synced') this.scheduleTitleSync(rec.sessionId)
    }
    return true
  }

  registryCliRun(args, timeoutMs = 8000) {
    return new Promise((resolve) => {
      let child
      let out = ''
      let err = ''
      let settled = false
      const finish = (val) => { if (!settled) { settled = true; resolve(val) } }
      try {
        child = spawn(this.config.pythonExe, [this.registryCli, ...args], {
          windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', WECHAT_REGISTRY_WORKSPACE: String(this.config.workspaceRoot || '{{WORKSPACE_ROOT}}'),
            ...(this.config.registryDshHome ? { WECHAT_REGISTRY_DSH_HOME: String(this.config.registryDshHome) } : {}) },
        })
      } catch (e) { finish({ ok: false, error: String(e?.message || e) }); return }
      const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } finish({ ok: false, error: '登记命令超时' }) }, timeoutMs)
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
      child.stdout.on('data', (d) => { out += d }); child.stderr.on('data', (d) => { err += d })
      child.on('error', (e) => { clearTimeout(timer); finish({ ok: false, error: String(e?.message || e) }) })
      child.on('close', () => {
        clearTimeout(timer)
        let obj = null
        try { obj = JSON.parse(String(out || '').trim().split('\n').filter(Boolean).pop()) } catch { /* below */ }
        if (obj && typeof obj === 'object') finish(obj)
        else finish({ ok: false, error: ('bad registry output: ' + out + ' ' + err).trim().slice(0, 500) })
      })
    })
  }

  queueRegistryOp(label, fn) {
    this.registryOps = this.registryOps.then(async () => {
      if (this.disposed) return
      try { await fn() } catch (e) { this.log(`registry op ${label} failed: ${e?.message || e}`) }
    })
    return this.registryOps
  }

  /** 顶层人类对话的命名/兜底事件：异步串行登记，绝不在 DSH append 发布栈里调用 rename。 */
  observeDialogNaming(session, event) {
    if (!session?.id || !event?.type || !isHumanTopLevelSession(session)) return
    const type = event.type
    if (type !== 'session/title' && type !== 'turn/end') return
    // 本次 rename 是插件自己补后缀（含超长标题的第一次截断尝试），不能反向覆盖登记的基础标题。
    if (type === 'session/title' && this.titleWriting.has(session.id)) return
    this.titleSessions.set(session.id, session)
    const raw = type === 'session/title' ? String(event.data?.title || '').trim() : ''
    this.queueRegistryOp(`observe-${type}-${session.id}`, () => this.handleDialogObservation(session, type, raw))
  }

  async handleDialogObservation(session, type, observedTitle) {
    if (this.disposed || !isHumanTopLevelSession(session)) return
    let title = observedTitle
    if (type === 'turn/end') {
      try {
        const svc = this.ctx?.get?.('sessionTitle')
        const snap = svc?.get?.(session)
        title = String(snap?.title || session.title || '').trim()
      } catch { /* fallback below */ }
      if (!title) title = '未命名对话'
    }
    if (!title) return
    if (!this.registryDoc && !this.loadDynamicDialogRoutes('before-register')) {
      this.log(`AUTO REGISTER paused: registry unavailable for session=${session.id}`)
      return
    }
    const h = session.header || {}
    const kind = (h.origin === 'rewind' || h.isSeeded || h.parentSession) ? 'fork' : 'normal'
    const out = await this.registryCliRun(['register-dialog', '--session', String(session.id), '--title', title, '--kind', kind])
    if (this.disposed) return
    if (!out?.ok) {
      this.log(`AUTO REGISTER failed session=${session.id}: ${String(out?.error || 'no output').slice(0, 300)}`)
      return
    }
    this.loadDynamicDialogRoutes('after-register')
    const rec = Object.values(this.registryDoc?.dialogs || {}).find((r) => r.sessionId === session.id)
    if (!rec || rec.status !== 'active') return
    if (!out.existing) this.log(`AUTO REGISTER dialog ${String(rec.code)} -> ${session.id} kind=${kind} title=${JSON.stringify(title)} relay=${String(rec.sessionId) === this.config.sessionId ? 'main' : 'started'}`)
    else if (out.titleChanged) this.log(`AUTO TITLE base updated session=${session.id} code=${rec.code} base=${JSON.stringify(rec.titleBase)}`)
    this.titleWaitLive.delete(session.id)
    this.titleMissingLogged.delete(session.id)
    this.scheduleTitleSync(session, 0, true)
  }

  scheduleTitleSync(sessionOrId, delay, resetAttempts = false) {
    const id = typeof sessionOrId === 'string' ? sessionOrId : sessionOrId?.id
    if (this.disposed || !id) return
    if (typeof sessionOrId === 'object' && sessionOrId) this.titleSessions.set(id, sessionOrId)
    if (resetAttempts) { this.titleAttempts.delete(id); this.titleWaitLive.delete(id) }
    if (this.titleTimers.has(id) || this.titleInFlight.has(id) || this.titleWaitLive.has(id)) return
    const attempt = this.titleAttempts.get(id) || 0
    if (attempt >= 6) return
    const wait = delay === undefined ? [0, 80, 250, 800, 2000, 5000][Math.min(attempt, 5)] : delay
    const timer = setTimeout(() => {
      this.titleTimers.delete(id)
      this.attemptTitleSync(id).catch((e) => this.log(`AUTO TITLE worker failed ${id}: ${e?.message || e}`))
    }, wait)
    timer.unref?.()
    this.titleTimers.set(id, timer)
  }

  async attemptTitleSync(id) {
    if (this.disposed || this.titleInFlight.has(id)) return
    const rec = Object.values(this.registryDoc?.dialogs || {}).find((r) => r.sessionId === id && r.status === 'active')
    if (!rec) return
    const code = String(rec.code)
    let session = this.titleSessions.get(id)
    if (!session) {
      try { session = this.ctx?.get?.('agents')?.get?.(id)?.session } catch { /* below */ }
    }
    if (!session) {
      // DSH 的 sessionTitle.rename 只接受在线会话。历史可见对话补标题时让 DSH 官方解析器按需恢复一次；
      // 只恢复会话、改显示名并写持久标题事件，不注入消息，不触发模型回合。
      try {
        const sc = this.ctx?.get?.('sessionController')
        if (sc && typeof sc.resolveAgent === 'function') {
          this.titleWaitLive.add(id)
          const resolved = await sc.resolveAgent(id)
          if (resolved?.agent?.session) {
            session = resolved.agent.session
            this.titleSessions.set(id, session)
            this.titleWaitLive.delete(id)
            this.log(`AUTO TITLE cold session resolved for suffix ${id}/${code}`)
          } else if (resolved?.error) {
            const msg = String(resolved.error?.message || resolved.error).slice(0, 220)
            if (!this.titleMissingLogged.has(id)) this.log(`AUTO TITLE cannot resolve ${id}/${code}: ${msg}; route stays active`)
          }
        }
      } catch (e) {
        if (!this.titleMissingLogged.has(id)) this.log(`AUTO TITLE resolve failed ${id}/${code}: ${String(e?.message || e).slice(0, 220)}; route stays active`)
      }
    }
    if (!session) {
      this.titleWaitLive.add(id)
      if (!this.titleMissingLogged.has(id)) {
        this.titleMissingLogged.add(id)
        this.log(`AUTO TITLE waiting for live session ${id}/${code}; route stays active`)
      }
      return
    }
    this.titleSessions.set(id, session)
    let retry = false
    this.titleInFlight.add(id)
    try {
      const svc = this.ctx?.get?.('sessionTitle')
      if (!svc || typeof svc.rename !== 'function' || typeof svc.get !== 'function') throw new Error('sessionTitle service unavailable')
      const suffix = `（${code}）`
      const base = dialogBaseTitle(rec.titleBase)
      const suffixStyle = `${base}${suffix}`
      // 不侵入 DSH 的侧栏布局：估算尾部编号会被省略的标题才把编号前置，短标题和原有编号保持尾插。
      const prefixStyle = estimatedTitleWidth(suffixStyle) > 185
      let desired = prefixStyle ? `${suffix}${base}` : suffixStyle
      const snapTitle = (x) => String((typeof x === 'string' ? x : x?.title) || '').trim()
      const svcCurrent = () => snapTitle(svc.get(session)?.title)
      let rendered = svcCurrent()
      if (rendered !== desired) {
        let res
        this.titleWriting.add(id)
        try { res = svc.rename(session, desired) } finally { this.titleWriting.delete(id) }
        rendered = snapTitle(res)
        if (rendered !== desired && prefixStyle) {
          // 前置编号后即使长标题尾部被 DSH 截短，编号仍在最前；登记保留完整基础标题。
          if (!rendered.startsWith(suffix)) throw new Error(`prefix code missing after title normalization: ${JSON.stringify(rendered)}`)
        } else if (rendered !== desired) {
          // DSH 按 UTF-8 字节限制标题；原基础名过长时，保编号后缀、缩短显示前缀，登记真值不改。
          const budget = Buffer.byteLength(rendered, 'utf8') - Buffer.byteLength(suffix, 'utf8') - 4
          let short = ''
          for (const ch of base) {
            if (Buffer.byteLength(short + ch, 'utf8') > Math.max(1, budget)) break
            short += ch
          }
          short = short.trim()
          if (!short) throw new Error('title byte budget too small for numeric suffix')
          desired = `${short}${suffix}`
          this.titleWriting.add(id)
          try { res = svc.rename(session, desired) } finally { this.titleWriting.delete(id) }
          rendered = snapTitle(res)
          if (rendered !== desired) throw new Error(`rename normalized to a different title (desired bytes=${Buffer.byteLength(desired, 'utf8')}, got bytes=${Buffer.byteLength(rendered, 'utf8')})`)
        }
      }
      if (!rendered) throw new Error('title service returned empty title')
      this.log(`AUTO TITLE synced session=${id} code=${code} rendered=${JSON.stringify(rendered)}`)
      this.titleAttempts.delete(id)
      this.titleMissingLogged.delete(id)
      await this.queueRegistryOp(`title-receipt-${id}`, async () => {
        const out = await this.registryCliRun(['mark-title', '--session', id, '--code', code, '--rendered', rendered])
        if (!out?.ok) this.log(`TITLE RECEIPT not saved session=${id}/${code}: ${out?.error || 'unknown'}; will retry`)
        if (!this.disposed) this.loadDynamicDialogRoutes('title-receipt')
      })
    } catch (e) {
      const n = (this.titleAttempts.get(id) || 0) + 1
      this.titleAttempts.set(id, n)
      this.log(`AUTO TITLE retry ${n}/6 session=${id}/${code}: ${String(e?.message || e).slice(0, 240)}`)
      retry = true
    } finally {
      this.titleInFlight.delete(id)
      if (retry && !this.disposed) this.scheduleTitleSync(id)
    }
  }

  maybePurgeTombstones() {
    const now = Date.now()
    if (now - this.lastPurgeAt < 60000) return
    const tombs = Object.entries(this.registryDoc?.tombstones || {})
    if (!tombs.some(([, t]) => Number(t.expiresAt || 0) * 1000 <= now)) return
    this.lastPurgeAt = now
    this.queueRegistryOp('purge-tombstones', async () => {
      const out = await this.registryCliRun(['purge-tombstones'])
      if (out?.ok) { if (!this.disposed) this.loadDynamicDialogRoutes('purged') }
      else this.log(`PURGE tombstones deferred: ${out?.error || 'unknown'}`)
    })
  }

  activeTurn(turn) {
    const st = this.state
    if (!st.activeTurns[turn]) {
      st.activeTurns[turn] = { turn, keys: [], msgIds: [], lastAssistantSeq: 0, lastAssistantText: '', startedAt: nowIso(), noWechatReply: false,
        replyCode: String(this.mainCode || '100') }
    }
    return st.activeTurns[turn]
  }

  processEvent(event, mode) {
    const st = this.state
    // 来源归属：所有事件按 seq 顺序喂给 SourceAttributor（目录/派活/job/goal/用户消息都要维护）。
    try {
      this.attributor?.ingest(event)
    } catch (e) {
      this.log(`attributor.ingest(${event.type}#${event.seq}) failed: ${e?.message || e}`)
    }
    switch (event.type) {
      case 'turn/start': {
        const turn = event.data?.turn
        if (turn === undefined) break
        st.currentTurn = turn
        const t = this.activeTurn(turn)
        if (!t.startedAt) t.startedAt = nowIso()
        break
      }
      case 'user/message': {
        const data = event.data || {}
        const id = data.id
        if (!id) break
        const key = st.msgIndex[id] || this.pendingMsgKeys.get(id)
        if (!key) break
        const turn = st.currentTurn
        if (turn === null || turn === undefined) break
        const t = this.activeTurn(turn)
        if (!t.keys.includes(key)) t.keys.push(key)
        if (!t.msgIds.includes(id)) t.msgIds.push(id)
        const info = st.seenInbound[key]
        if (info) {
          info.turn = turn
          info.state = 'in-turn'
          if (info.replyPolicy === 'dsh-only') t.noWechatReply = true
        }
        this.log(`user/message admitted: wechatKey=${key} msgId=${id} -> turn ${turn}`)
        break
      }
      case 'assistant/message': {
        const turn = event.data?.turn
        if (turn === undefined) break
        const content = event.data?.message?.content
        let text = ''
        if (Array.isArray(content)) {
          text = content
            .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
            .map((b) => b.text)
            .join('\n')
            .trim()
        }
        const t = this.activeTurn(turn)
        t.lastAssistantSeq = event.seq
        t.lastAssistantText = text
        t.lastAssistantAt = nowIso()
        this.log(`assistant/message turn=${turn} step=${event.data?.step} seq=${event.seq} textLen=${text.length}`)
        break
      }
      case 'turn/end': {
        this.finalizeTurn(event)
        break
      }
      default:
        break
    }
  }

  finalizeTurn(event) {
    const st = this.state
    const turn = event.data?.turn
    if (turn === undefined) return
    const reason = event.data?.reason || {}
    const reasonKind = typeof reason === 'string' ? reason : (reason.kind || 'unknown')
    const t = st.activeTurns[turn] || { turn, keys: [], msgIds: [], lastAssistantText: '' }
    delete st.activeTurns[turn]
    if (st.currentTurn === turn) st.currentTurn = null
    const wechatKeys = [...(t.keys || [])]
    // 来源归属（source-policy.js）：只有 channel==='wechat' 的轮次才允许自动回微信。
    // 界面来源、混合/未知归属一律不发，并把原因写进日志与 finishedTurns。
    let attr
    try {
      attr = this.attributor ? this.attributor.attributeTurn(turn) : { channel: CHANNEL.UNKNOWN, reason: 'no-attributor', detail: '' }
    } catch (e) {
      attr = { channel: CHANNEL.UNKNOWN, reason: 'attributor-error', detail: String(e?.message || e) }
    }
    const channel = attr.channel || CHANNEL.UNKNOWN
    const isWechat = channel === CHANNEL.WECHAT
    const noWechatReply = !!t.noWechatReply
    const finalText = String(t.lastAssistantText || '').trim()
    const replyCode = String(t.replyCode || this.mainCode || '100')
    const fin = {
      turn,
      reason: reasonKind,
      isWechat,
      noWechatReply,
      channel,
      channelReason: attr.reason || '',
      channelDetail: String(attr.detail || '').slice(0, 500),
      wechatKeys,
      hasText: !!finalText,
      textPreview: finalText.slice(0, 120),
      textLen: finalText.length,
      at: nowIso(),
      action: 'none',
    }
    st.finishedTurns[turn] = fin
    this.log(`turn/end turn=${turn} reason=${reasonKind} channel=${channel} why=${attr.reason || '?'} isWechat=${isWechat} noWechatReply=${noWechatReply} keys=${wechatKeys.length} finalTextLen=${finalText.length} | ${String(attr.detail || '').slice(0, 400)}`)

    if (reasonKind === 'completed' || reasonKind === 'max-tokens') {
      if (finalText) {
        if (isWechat && !noWechatReply) {
          if (this.mainStatus !== 'active') {
            fin.action = `suppressed-main-${this.mainStatus}`
            this.log(`turn ${turn} NOT sent to WeChat: main dialog status=${this.mainStatus} code=${replyCode}`)
          } else {
            const r = this.enqueueReply(finalText, turn, { origin: 'turn-reply', destination: 'ai-acceptance', routeCode: replyCode })
            fin.action = r === 'queued' ? 'reply-queued' : `reply-${r}`
          }
        } else if (noWechatReply) {
          fin.action = 'suppressed-dsh-only'
          this.log(`turn ${turn} NOT sent to WeChat: B${replyCode} says DSH-only reply`)
        } else {
          fin.action = `suppressed-${channel}`
          this.log(`turn ${turn} NOT sent to WeChat: channel=${channel} why=${attr.reason || '?'} (${String(attr.detail || '').slice(0, 300)})`)
        }
      } else {
        fin.action = 'no-visible-text'
        this.log(`turn ${turn} completed without visible assistant text; nothing to mirror`)
      }
    } else if (reasonKind === 'forked') {
      fin.action = 'ignored-fork'
    } else if (isWechat && !noWechatReply && this.mainStatus === 'active') {
      const label = {
        aborted: '回合被取消',
        error: '处理过程出错',
        blocked: '处理被阻断',
        interrupted: '回合被中断',
      }[reasonKind] || `未正常完成（${reasonKind}）`
      const notice = `【{{INBOUND_GROUP_NAME}}通道】你发来的消息已收到，但总控${label}，这次没有拿到最终答复。请稍后重发消息再试。`
      const r = this.enqueueReply(notice, turn, { origin: 'failure-notice', destination: 'ai-acceptance', routeCode: replyCode })
      fin.action = r === 'queued' ? 'notice-queued' : `notice-${r}`
    } else {
      fin.action = `ignored-${channel}-failure`
      this.log(`turn ${turn} non-completed (${reasonKind}) not sent to WeChat: channel=${channel} why=${attr.reason || '?'}`)
    }
    this.trimState()
    this.saveState()
    this.schedulePumpOutbox()
  }

  /** 把最终答复/失败提示切成段放进 outbox。返回 'queued' 或去重原因。 */
  enqueueReply(text, turn, opts = {}) {
    const st = this.state
    const routeCode = normalizeDialogCode(opts.routeCode || this.mainCode || '100')
    if (!routeCode) return 'invalid-route-code'
    const turnKey = `${routeCode}:${turn}`
    if (st.repliedTurns[turnKey]) return 'duplicate-turn'
    if (st.outbox.some((e) => String(e.routeCode || this.mainCode || '100') === routeCode && e.sourceTurn === turn && (e.origin === 'turn-reply' || e.origin === 'failure-notice'))) return 'duplicate-outbox'
    const whole = String(text ?? '').replace(/\r\n/g, '\n').trim()
    const parts = this.config.chunkChars > 0 ? chunkText(whole, this.config.chunkChars) : (whole ? [whole] : [])
    if (!parts.length) return 'empty'
    // C 开头+对话框代号 的出站硬校验：A 类正式回复必须由模型自己写成 C<代号> + 换行 + 正文；代码不代写、不去掉。
    const prefix = `C${routeCode}`
    if (opts.destination === 'ai-acceptance' && opts.origin === 'turn-reply' && !matchesReplyCode(text, routeCode)) {
      this.log(`OUTBOUND blocked: missing ${prefix}\\n prefix for route ${routeCode} turn ${turn} (not sent to WeChat)`)
      return `missing-${prefix.toLowerCase()}-prefix`
    }
    const ids = []
    for (let i = 0; i < parts.length; i++) {
      const id = `${opts.origin === 'failure-notice' ? 'notice' : 'reply'}-t${turn}-p${i + 1}-${randomUUID().slice(0, 8)}`
      st.outbox.push({
        id,
        kind: 'text',
        origin: opts.origin || 'turn-reply',
        sourceTurn: turn,
        routeCode,
        part: i + 1,
        parts: parts.length,
        destination: opts.destination || null,
        text: parts[i],
        chars: parts[i].length,
        state: 'pending',
        attempts: 0,
        createdAt: nowIso(),
        error: null,
        echo: null,
      })
      ids.push(id)
    }
    st.repliedTurns[turnKey] = { at: nowIso(), origin: opts.origin || 'turn-reply', routeCode, replyIds: ids, parts: parts.length, textPreview: String(text).slice(0, 120) }
    if (opts.origin === 'failure-notice') st.stats.notices = (st.stats.notices || 0) + 1
    this.saveState()
    this.log(`reply queued for route=${routeCode} turn=${turn}: origin=${opts.origin || 'turn-reply'} parts=${parts.length} ids=${ids.join(',')}`)
    return 'queued'
  }

  schedulePumpOutbox() {
    setTimeout(() => { this.pumpOutbox() }, 20).unref?.()
  }

  /** 审批信箱/结果提示的独立出站条目：与模型回合无关，由宿主定时泵在{{INBOUND_GROUP_NAME}}后台发送。 */
  enqueueApprovalNotice(text, routeCode, origin = 'approval-request', token = null) {
    const st = this.state
    const body = String(text ?? '').trim()
    if (!st || !body) return null
    const id = `${origin}-${randomUUID().slice(0, 12)}`
    st.outbox.push({
      id, kind: 'text', origin, sourceTurn: null, part: 1, parts: 1, destination: 'ai-acceptance', routeCode: String(routeCode ?? ''),
      approvalToken: token || null, text: body, chars: body.length, state: 'pending', attempts: 0,
      createdAt: nowIso(), error: null, echo: null,
    })
    this.trimState()
    this.saveState()
    this.schedulePumpOutbox()
    return id
  }

  /** 只撤销尚未提交的通知；已经进入发送中的保留，由发送器自己的回声/结果确认。 */
  cancelPendingApprovalNotice(id) {
    if (!id || !this.state) return false
    const i = this.state.outbox.findIndex((e) => e.id === id && e.state === 'pending')
    if (i < 0) return false
    this.state.outbox.splice(i, 1)
    this.saveState()
    return true
  }

  /** 主号发送 A 类正式回复：默认发回配置的输出群（V2.2 与输入同为{{INBOUND_GROUP_NAME}}）；显式传 target/room 可覆盖。 */
  sendAiAcceptance(text, target = (this.config.outputGroupName || this.config.groupName), room = (this.config.outputRoomId || this.config.roomId)) {
    return new Promise((resolve) => {
      let out = ''
      let err = ''
      let done = false
      let child
      const finish = (val) => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(val)
      }
      try {
        child = spawn(this.config.pythonExe, [path.join(path.dirname(this.config.workerScript), 'send_ai_acceptance.py'), target, room], {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      } catch (e) {
        resolve({ ok: false, error: 'send_ai_acceptance spawn: ' + (e?.message || e) })
        return
      }
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* ignore */ }
        finish({ ok: false, error: 'send_ai_acceptance timeout after 60s' })
      }, 60000)
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (d) => { out += d })
      child.stderr.on('data', (d) => { err += d })
      child.on('error', (e) => finish({ ok: false, error: 'send_ai_acceptance error: ' + (e?.message || e) }))
      child.on('close', () => {
        try {
          const line = out.trim().split('\n').filter(Boolean).pop()
          const j = JSON.parse(line)
          if (j.ok) finish({ ok: true, data: { echo: j.echo } })
          else finish({ ok: false, error: String(j.error || 'send_ai_acceptance failed'), retryable: !!j.retryable, code: j.code || null })
        } catch {
          finish({ ok: false, error: ('bad output: ' + out.slice(0, 300) + ' ' + err.slice(0, 300)).slice(0, 700) })
        }
      })
      try { child.stdin.end(String(text ?? ''), 'utf8') } catch (e) { finish({ ok: false, error: 'stdin: ' + (e?.message || e) }) }
    })
  }

  // ------------------------------------------------------------------- inbound
  ack(key) {
    try { this.worker?.notify({ id: `ack-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`, cmd: 'ack', key }) } catch { /* ignore */ }
  }

  /** 输入/输出合并到{{INBOUND_GROUP_NAME}}后，主号自己发出的正式回复也会被轮询到。发送器在提交前写持久意图、
   * 确认后写 DB 回声键；这里和 dock-outbound 台账一起识别自发消息，绝不送回模型或回“格式不对”。 */
  isDockOutboundEcho(msg) {
    try {
      if (String(msg?.type || '') !== '文本' || Number(msg?.sender_id || 0) !== 2) return false
      // 用户从主号桌面手动输入的路由命令（A/B + 数字）仍可送到对应 DSH 对话，不能当回声吞掉。
      const asCommand = parseInboundCode(msg.text, null)
      if (asCommand && (asCommand.flag === 'A' || asCommand.flag === 'B')) return false
      const key = `${msg.shard || ''}|${msg.local_id}|${msg.seq}`
      const now = Date.now() / 1000
      const room = msg.roomId || this.config.roomId
      for (const name of ['dock-outbound.json', 'bridge-outbound.json']) {
        try {
          const file = path.join(this.config.stateDir, 'worker', name)
          if (!fs.existsSync(file)) continue
          const obj = JSON.parse(fs.readFileSync(file, 'utf8'))
          if (Array.isArray(obj.confirmed) && obj.confirmed.some((x) => x?.key === key && now - Number(x.at || 0) < 300)) return true
          if (Array.isArray(obj.intents) && obj.intents.some((x) => x?.room === room && String(x.text || '') === String(msg.text || '').trim() && now - Number(x.at || 0) < 120)) return true
        } catch { /* 单份台账瞬时不可读不阻断另一份检查 */ }
      }
      return false
    } catch { return false }
  }

  onInbound(envelope) {
    if (this.disposed) return
    const msg = envelope?.msg
    if (!msg || !msg.key) return
    // 收到消息先重读已提交登记快照，避免 CLI 刚改号/归档的一秒内仍按旧路由放行。
    this.loadDynamicDialogRoutes('inbound')
    const st = this.state
    if (msg.roomId && msg.roomId !== this.config.roomId) {
      this.log(`REJECT inbound from unexpected room ${msg.roomId} (key=${msg.key}); acking to drop`)
      this.ack(msg.key)
      return
    }
    if (st.seenInbound[msg.key] || st.queue.some((q) => q.key === msg.key)) {
      this.log(`duplicate inbound ${msg.key} (already queued/injected); acking again`)
      this.ack(msg.key)
      return
    }
    if (this.isDockOutboundEcho(msg)) {
      st.seenInbound[msg.key] = { state: 'ignored-dock-outbound', type: String(msg.type || ''), at: nowIso(), textPreview: String(msg.text ?? '').slice(0, 120) }
      this.saveState()
      this.ack(msg.key)
      this.log(`INBOUND ignored own outbound echo (dock/bridge ledger): key=${msg.key}`)
      return
    }
    // 审批答复止于宿主：识别为审批消息后绝不送进 AI，也不与 A/B/C 协议混用。
    try {
      const approval = this.approvalInbox?.handleInbound(msg)
      if (approval?.handled) {
        st.seenInbound[msg.key] = { state: `handled-approval-${approval.action || 'command'}`, type: String(msg.type || ''), at: nowIso(),
          ...(approval.token ? { approvalToken: approval.token, outcome: approval.outcome || null } : {}), textPreview: String(msg.text ?? '').slice(0, 80) }
        this.trimState()
        this.saveState()
        this.ack(msg.key)
        this.log(`APPROVAL inbound handled action=${approval.action || 'none'} token=${approval.token || '-'} outcome=${approval.outcome || '-'} key=${msg.key}`)
        return
      }
    } catch (e) {
      this.log(`approval inbound recognition failed (fail closed, not injected): ${String(e?.stack || e).slice(0, 500)}`)
      this.ack(msg.key)
      return
    }
    const typ = String(msg.type || '')
    if (typ !== '文本') {
      // 图片/文件/视频/语音等非文字内容：先缓存，不单独注入；下一条正确的 B100 到达时一起送入。
      const media = {
        key: msg.key,
        type: typ || '未知类型',
        text: String(msg.text ?? ''),
        content: String(msg.content ?? '').slice(0, 32000),
        seq: msg.seq,
        localId: msg.local_id,
        shard: msg.shard,
        createTime: msg.create_time,
        filePath: msg.filePath || null,
        transcript: msg.transcript || null,
        receivedAt: nowIso(),
      }
      if (!Array.isArray(st.pendingMedia)) st.pendingMedia = []
      st.pendingMedia.push(media)
      if (st.pendingMedia.length > 30) st.pendingMedia = st.pendingMedia.slice(-30)
      st.seenInbound[msg.key] = { state: 'buffered', type: media.type, at: nowIso(), textPreview: media.text.slice(0, 120) }
      this.saveState()
      this.ack(msg.key)
      this.log(`INBOUND media buffered: key=${msg.key} type=${media.type} pendingMedia=${st.pendingMedia.length}`)
      return
    }
    // 我们自动回的“格式不对”也出现在{{INBOUND_GROUP_NAME}}（发件=绑定用户本人），不拦截会无限循环。
    if (String(msg.text ?? '').trim() === '格式不对') {
      st.seenInbound[msg.key] = { state: 'ignored-auto-reply', type: typ, at: nowIso(), textPreview: '格式不对' }
      this.saveState()
      this.ack(msg.key)
      this.log(`INBOUND ignored own auto-reply (format-error): key=${msg.key}`)
      return
    }
    // 小窗发出的 D + 两位位号是用户特权通道：只用于用户直接发微信群，不注入任何 DSH 对话，也不回“格式不对”。
    const incomingHeader = String(msg.text ?? '').replace(/\r\n?/g, '\n').split('\n')[0]
    if (/^D\d{2}$/.test(incomingHeader)) {
      st.seenInbound[msg.key] = { state: 'ignored-user-dock', type: typ, at: nowIso(), textPreview: String(msg.text ?? '').slice(0, 120) }
      this.saveState()
      this.ack(msg.key)
      this.log(`INBOUND ignored user dock message (${incomingHeader}); not injected, no auto-reply`)
      return
    }
    const parsed = parseInboundCode(msg.text, null)
    if (!parsed) {
      st.seenInbound[msg.key] = {
        state: 'rejected-format', type: typ, at: nowIso(),
        textPreview: String(msg.text ?? '').slice(0, 200),
      }
      this.saveState()
      this.ack(msg.key)
      this.log(`INBOUND rejected format (must be "A|B + registered dialog code + \\n + content"): key=${msg.key}`)
      this.enqueueFormatError()
      return
    }
    if (parsed.flag === 'A' || parsed.flag === 'B') {
      const rec = Object.values(this.registryDoc?.dialogs || {}).find((r) => String(r.code) === String(parsed.code))
      if (!rec && !this.registryDoc) {
        st.seenInbound[msg.key] = { state: 'rejected-registry-unavailable', routeCode: parsed.code, at: nowIso() }
        this.saveState(); this.ack(msg.key)
        this.log(`INBOUND refused ${parsed.flag}${parsed.code}: dialog registry unavailable`)
        return
      }
      if (rec && rec.status === 'archived') {
        st.seenInbound[msg.key] = { state: 'rejected-archived', routeCode: parsed.code, at: nowIso() }
        this.saveState(); this.ack(msg.key)
        this.log(`INBOUND refused ${parsed.flag}${parsed.code}: dialog archived; not injected, no pending turn`)
        this.notifyFailure(`对话 ${parsed.code} 已归档，这条消息没有送入。请先在 DSH 中恢复该对话后再发送。`)
        return
      }
      if (!rec || rec.status !== 'active') {
        st.seenInbound[msg.key] = { state: 'rejected-unregistered', routeCode: parsed.code, at: nowIso() }
        this.saveState(); this.ack(msg.key)
        this.log(`INBOUND refused ${parsed.flag}${parsed.code}: code not active/registered (deleted codes enter cooldown)`)
        this.enqueueFormatError()
        return
      }
    }
    const attachments = Array.isArray(st.pendingMedia) ? st.pendingMedia.splice(0) : []
    for (const a of attachments) {
      if (st.seenInbound[a.key]) st.seenInbound[a.key].state = 'attached'
    }
    const relay = this.relays?.get(String(parsed.code))
    if (relay) {
      const policy = parsed.flag === 'B' ? 'dsh-only' : 'wechat-after-review'
      st.seenInbound[msg.key] = { state: 'handed-to-route', routeCode: parsed.code, msgId: this.msgIdFor(msg.key), turn: null, at: nowIso(),
        textPreview: String(parsed.content || '').slice(0, 160), type: typ, seq: msg.seq, createTime: msg.create_time, replyPolicy: policy,
        attachmentCount: attachments.length }
      this.trimState()
      this.saveState()
      this.ack(msg.key)
      this.log(`INBOUND handed to dialog ${parsed.code}: key=${msg.key} flag=${parsed.flag} chars=${parsed.content.length} attachments=${attachments.length} replyPolicy=${policy}`)
      relay.accept(msg, parsed, attachments)
      return
    }
    const item = {
      key: msg.key,
      text: parsed.content,
      code: parsed.code,
      codeFlag: parsed.flag,
      type: typ,
      seq: msg.seq,
      localId: msg.local_id,
      shard: msg.shard,
      createTime: msg.create_time,
      senderId: msg.sender_id,
      receivedAt: nowIso(),
      attempts: 0,
      attachments,
      replyPolicy: (parsed.flag === 'B' || parsed.flag === 'D') ? 'dsh-only' : 'wechat-after-review',
      routeCode: parsed.code,
    }
    st.queue.push(item)
    this.trimState()
    this.saveState()
    this.ack(msg.key)
    this.log(`INBOUND queued: key=${msg.key} type=${msg.type} code=${item.codeFlag}${item.code} chars=${item.text.length} attachments=${attachments.length} queue=${st.queue.length} replyPolicy=${item.replyPolicy}`)
    setImmediate(() => { this.pumpInbound() })
  }

  buildInboundText(item) {
    const t = formatWechatTime(item.createTime)
    const atts = Array.isArray(item.attachments) ? item.attachments : []
    const tag = `${item.codeFlag}${item.code}`
    const hint = item.codeFlag === 'D'
      ? '[通道提示：这是用户从 DSH 微信小窗发到「{{INBOUND_GROUP_NAME}}」（位号 01）的消息，由小窗自动加了 D01。它属于小窗特权输入，无需 A/B 格式；只需要在 DSH 回复，不要自动发回微信。]'
      : item.replyPolicy === 'dsh-only'
        ? `[通道提示：这是绑定用户从微信群「{{INBOUND_GROUP_NAME}}」用 ${tag} 发来的消息。B 表示只需在 DSH 界面用普通文字回复，不要以 C 开头，最终答复不会发回微信群，也不要调用 wechat_send_file 往微信发东西。]`
        : `[通道提示：这是绑定用户从微信群「${this.config.groupName}」用 ${tag} 发来的消息。A 表示需要把最终答复发回微信端：你的最终可见答复必须自己写成 C${item.code} + 换行 + 正文（代码会硬校验，不代写不去掉），代码会由主号发到「${this.config.outputGroupName}」群（与输入同一个群，指令和回复会出现在这里）。请直接处理；此路径不要调用 wechat_send_file 往微信发东西。]`
    let body = item.text
    if (atts.length > 0) {
      const blocks = atts.map((a, i) => {
        let extra = ''
        let fp = a.filePath
        let tr = a.transcript
        if (!fp && a.localId) {
          try {
            const mf = path.join(this.config.workspaceRoot, 'content', 'wechat-dock', 'inbox', 'materialized.json')
            const rec = JSON.parse(fs.readFileSync(mf, 'utf8'))[`${this.config.roomId}|${a.localId}`]
            if (rec?.filePath && fs.existsSync(rec.filePath)) { fp = rec.filePath; tr = tr || rec.transcript }
          } catch { /* not materialized yet */ }
        }
        if (fp) extra += `\n[已显式下载到指定 inbox] ${fp}`
        else extra += '\n[尚未下载到指定 inbox；只有用户明确要求读取/发送时才可按需下载，不自动下载]'
        if (tr) extra += `\n[语音转写] ${tr}`
        return `（附件 ${i + 1}/${atts.length}｜${formatWechatTime(a.createTime)}｜${a.type}）\n${describeAttachment(a)}${extra}`
      })
      body = `【同一条 ${tag} 之前暂存的 ${atts.length} 条非文字内容，随这条一起送入】\n${blocks.join('\n\n')}\n\n【${tag} 正文】\n${body}`
    }
    return `【微信群·{{INBOUND_GROUP_NAME}}】用户通过微信发来消息（${t}）：\n${body}\n\n${hint}`
  }

  async pumpInbound() {
    if (this.pumpingInbound || this.disposed) return
    this.pumpingInbound = true
    try {
      while (!this.disposed && this.state.queue.length > 0) {
        const item = this.state.queue[0]
        let agent
        try {
          agent = await this.ensureAgent()
        } catch (e) {
          item.attempts = (item.attempts || 0) + 1
          item.lastError = String(e?.message || e).slice(0, 300)
          this.saveState()
          this.log(`ensureAgent failed for inbound ${item.key} (attempt ${item.attempts}): ${item.lastError}`)
          if (item.attempts >= 5) {
            this.state.queue.shift()
            this.state.seenInbound[item.key] = { state: 'failed', error: `ensureAgent: ${item.lastError}`, at: nowIso(), textPreview: item.text.slice(0, 120) }
            this.notifyFailure(`无法打开绑定的 DSH 会话（${this.config.sessionId}），这条微信消息未能送入。请稍后重发。`)
            this.saveState()
            continue
          }
          setTimeout(() => { this.pumpInbound() }, 8000).unref?.()
          break
        }
        if (this.disposed) break
        const msgId = this.msgIdFor(item.key)
        // 崩溃恢复：如果上一次 followup 已成功（msgId 已出现在会话历史里），不要重复注入。
        let alreadyInLog = false
        try {
          if (typeof agent.session?.snapshotEvents === 'function') {
            const evs = agent.session.snapshotEvents() || []
            alreadyInLog = evs.some((ev) => ev?.type === 'user/message' && ev.data?.id === msgId)
          }
        } catch { /* ignore */ }
        if (alreadyInLog) {
          this.log(`inbound ${item.key} already present in session log as ${msgId}; not injecting again`)
          this.state.queue.shift()
          this.state.seenInbound[item.key] = { state: 'injected', msgId, turn: null, at: nowIso(), recovered: true, textPreview: item.text.slice(0, 120) }
          this.state.msgIndex[msgId] = item.key
          this.rememberWechatMsgId(msgId)
          this.saveState()
          continue
        }
        if (this.mainCode) item.code = String(this.mainCode)
        const text = this.buildInboundText(item)
        const message = deepFreeze({
          id: msgId,
          role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
        })
        // 在 followup 触发 user/message 事件前先写入，让事件处理读到 replyPolicy 等字段。
        this.state.seenInbound[item.key] = {
          state: 'injecting',
          msgId,
          turn: null,
          at: nowIso(),
          textPreview: item.text.slice(0, 160),
          type: item.type,
          seq: item.seq,
          createTime: item.createTime,
          replyPolicy: item.replyPolicy || 'auto',
          attachmentCount: Array.isArray(item.attachments) ? item.attachments.length : 0,
        }
        this.saveState()
        this.pendingMsgKeys.set(msgId, item.key)
        this.rememberWechatMsgId(msgId)
        try {
          agent.followup(message)
        } catch (e) {
          this.pendingMsgKeys.delete(msgId)
          item.attempts = (item.attempts || 0) + 1
          item.lastError = String(e?.message || e).slice(0, 300)
          this.saveState()
          this.log(`followup failed for inbound ${item.key} (attempt ${item.attempts}): ${item.lastError}`)
          if (item.attempts >= 3) {
            this.state.queue.shift()
            this.state.seenInbound[item.key] = { state: 'failed', error: `followup: ${item.lastError}`, at: nowIso(), textPreview: item.text.slice(0, 120) }
            this.notifyFailure(`把微信消息送入绑定会话失败：${item.lastError}`)
            this.saveState()
            continue
          }
          setTimeout(() => { this.pumpInbound() }, 5000).unref?.()
          break
        }
        // followup 返回即已入 inbox（durable splice）；记录映射
        this.state.queue.shift()
        this.state.seenInbound[item.key] = {
          state: 'injected',
          msgId,
          turn: null,
          at: nowIso(),
          textPreview: item.text.slice(0, 160),
          type: item.type,
          replyPolicy: item.replyPolicy || 'auto',
          attachmentCount: Array.isArray(item.attachments) ? item.attachments.length : 0,
          seq: item.seq,
          createTime: item.createTime,
        }
        this.state.msgIndex[msgId] = item.key
        this.rememberWechatMsgId(msgId)
        this.state.stats.injected = (this.state.stats.injected || 0) + 1
        this.trimState()
        this.saveState()
        this.log(`INJECTED inbound -> session ${this.config.sessionId}: key=${item.key} msgId=${msgId} chars=${text.length}`)
      }
    } catch (e) {
      this.log(`pumpInbound crashed: ${e?.stack || e}`)
    } finally {
      this.pumpingInbound = false
      this.pendingMsgKeys.clear()
    }
  }

  notifyFailure(text) {
    // 无法通过正常回复路径时（会话都打不开），直接把一条提示排进 outbox；能否送达由发送层决定。
    try {
      const id = `notice-conn-${randomUUID().slice(0, 8)}`
      this.state.outbox.push({
        id, kind: 'text', origin: 'failure-notice', sourceTurn: null, part: 1, parts: 1, destination: 'ai-acceptance',
        text: `【{{INBOUND_GROUP_NAME}}通道】${text}`.slice(0, 1000), chars: 0, state: 'pending', attempts: 0,
        createdAt: nowIso(), error: null, echo: null,
      })
      this.saveState()
      this.schedulePumpOutbox()
    } catch { /* ignore */ }
  }

  enqueueFormatError() {
    try {
      const id = `formaterr-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
      this.state.outbox.push({
        id, kind: 'text', origin: 'format-error', sourceTurn: null, part: 1, parts: 1,
        text: '格式不对', chars: 4, state: 'pending', attempts: 0,
        createdAt: nowIso(), error: null, echo: null,
      })
      this.saveState()
      this.schedulePumpOutbox()
    } catch (e) {
      this.log(`enqueueFormatError failed: ${e?.message || e}`)
    }
  }

  // -------------------------------------------------------------------- outbox
  onWorkerReady(info) {
    // 重连后：先和 worker 出站台账对账（sending 的到底发没发），再补发 pending、补注入 queue
    this.runOutboxReconcile()
      .finally(() => {
        this.pumpOutbox()
        this.pumpInbound()
      })
  }

  onWorkerDisconnect() {
    this.log('worker disconnected; pending outbox commands will be reconciled when it is back')
  }

  /** 独立输出窗健康检查：只读发现 + 样式修复；确实缺失时由 output_window.py 自动重开。 */
  checkOutputWindow(reason = 'check') {
    if (this.disposed || this.checkingOutputWindow) return Promise.resolve(this.outputWindowLast)
    this.checkingOutputWindow = true
    return new Promise((resolve) => {
      let out = ''
      let err = ''
      let done = false
      let child
      const finish = (val) => {
        if (done) return
        done = true
        clearTimeout(timer)
        this.checkingOutputWindow = false
        resolve(val)
      }
      try {
        child = spawn(this.config.pythonExe, [path.join(path.dirname(this.config.workerScript), 'output_window.py'), 'ensure'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (e) {
        const val = { at: nowIso(), reason, ok: false, error: 'spawn output_window.py: ' + (e?.message || e) }
        this.outputWindowLast = val
        this.log(`OUTPUT WINDOW ${reason}: ${val.error}`)
        finish(val)
        return
      }
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* ignore */ }
        const val = { at: nowIso(), reason, ok: false, error: 'output_window.py timeout after 35s' }
        this.outputWindowLast = val
        this.log(`OUTPUT WINDOW ${reason}: ${val.error}`)
        finish(val)
      }, 35000)
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (d) => { out += d })
      child.stderr.on('data', (d) => { err += d })
      child.on('error', (e) => { finish({ at: nowIso(), reason, ok: false, error: String(e?.message || e) }) })
      child.on('close', (code) => {
        let j = null
        try { j = JSON.parse(out.trim().split('\n').filter(Boolean).pop()) } catch { /* ignore */ }
        const val = Object.assign({ at: nowIso(), reason, ok: false, exitCode: code }, j || { error: 'output_window.py 输出无法解析: ' + (err || out).slice(0, 300) })
        this.outputWindowLast = val
        if (val.ok) this.log(`OUTPUT WINDOW ${reason}: ok hwnd=${val.hwnd} recovered=${!!val.recovered} styleFixed=${!!val.style_fixed} exstyle=${val.exstyle}`)
        else this.log(`OUTPUT WINDOW ${reason}: UNAVAILABLE ${val.error || ''} ${String(err || '').slice(0, 200)}`)
        finish(val)
      })
    })
  }

  /** 主微信镜像自愈：只查桌面二；缺失才查桌面一，有已登录主窗则固定过去，两边都无就什么也不做。 */
  checkMainMirror(reason = 'check') {
    if (this.disposed || this.checkingMainMirror) return Promise.resolve(this.mainMirrorLast)
    this.checkingMainMirror = true
    return new Promise((resolve) => {
      let out = ''
      let err = ''
      let done = false
      let child
      const finish = (val) => {
        if (done) return
        done = true
        clearTimeout(timer)
        this.checkingMainMirror = false
        resolve(val)
      }
      try {
        child = spawn(this.config.pythonExe, [path.join(path.dirname(this.config.workerScript), 'main_mirror.py'), 'ensure'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (e) {
        const val = { at: nowIso(), reason, ok: false, state: 'spawn_failed', error: 'spawn main_mirror.py: ' + (e?.message || e) }
        this.mainMirrorLast = val
        finish(val)
        return
      }
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* ignore */ }
        const val = { at: nowIso(), reason, ok: false, state: 'timeout', error: 'main_mirror.py timeout after 20s' }
        this.mainMirrorLast = val
        this.log(`MAIN MIRROR ${reason}: UNAVAILABLE timeout`)
        finish(val)
      }, 20000)
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (d) => { out += d })
      child.stderr.on('data', (d) => { err += d })
      child.on('error', (e) => finish({ at: nowIso(), reason, ok: false, state: 'spawn_error', error: String(e?.message || e) }))
      child.on('close', (code) => {
        let j = null
        try { j = JSON.parse(out.trim().split('\n').filter(Boolean).pop()) } catch { /* ignore */ }
        const val = Object.assign({ at: nowIso(), reason, ok: false, exitCode: code }, j || { error: 'main_mirror.py 输出无法解析: ' + (err || out).slice(0, 300) })
        this.mainMirrorLast = val
        if (val.ok) this.log(`MAIN MIRROR ${reason}: ${val.state} hwnd=${val.hwnd ?? '-'} repaired=${!!val.repaired}${val.note ? ' note=' + val.note : ''}`)
        else this.log(`MAIN MIRROR ${reason}: UNAVAILABLE ${val.state || ''} ${val.error || ''} ${String(err || '').slice(0, 200)}`)
        finish(val)
      })
    })
  }

  async reconcileOutboxWithWorker() {
    if (!this.worker?.connected) return
    let status
    try {
      status = await this.worker.command({ cmd: 'status' }, 20000)
    } catch (e) {
      this.log(`reconcile: status failed: ${e?.message || e}`)
      return
    }
    if (!status?.ok) return
    const recent = Array.isArray(status.data?.outbound_recent) ? status.data.outbound_recent : []
    this.workerStatusCache = { at: nowIso(), data: status.data }
    let changed = false
    for (const entry of this.state.outbox) {
      if (entry.state !== 'sending' && entry.state !== 'pending') continue
      // V2.2：ai-acceptance 已改由独立后台发送器（send_ai_acceptance.py）同步确认，
      // 不再写入旧 worker 的 outbound ledger。旧 worker 的 status 中永远没有它，
      // 不能因此把仍在发送的条目翻回 pending（会重复发送），也不能干涉失败态。
      if (entry.destination === 'ai-acceptance') continue
      const match = recent.find((o) => o.client_id === entry.id)
      if (!match) {
        if (entry.state === 'sending') {
          entry.state = 'pending'
          entry.lastError = 'worker restarted without an outbound record for this reply; re-queued'
          changed = true
          this.log(`reconcile outbox ${entry.id}: no worker record -> pending again`)
        }
        continue
      }
      if (match.state === 'confirmed') {
        entry.state = 'sent'
        entry.sentAt = match.confirmed_at || nowIso()
        entry.echo = match.echo || null
        entry.error = null
        this.state.stats.repliesSent = (this.state.stats.repliesSent || 0) + 1
        changed = true
        this.log(`reconcile outbox ${entry.id}: confirmed by worker ledger echo=${match.echo?.key}`)
      } else if (match.state === 'failed' || match.state === 'unverified') {
        entry.state = 'failed'
        entry.error = match.error || match.gui_message || match.state
        entry.failedAt = nowIso()
        this.state.stats.failedSends = (this.state.stats.failedSends || 0) + 1
        changed = true
        this.log(`reconcile outbox ${entry.id}: ${match.state} -> failed (${String(entry.error).slice(0, 160)})`)
      }
    }
    if (changed) this.saveState()
  }

  async pumpOutbox() {
    if (this.disposed) return
    if (this.pumpingOutbox) { this.pumpingOutboxAgain = true; return }
    if (!this.worker?.connected) return
    this.pumpingOutbox = true
    try {
      for (;;) {
        if (this.disposed) break
        // 严格队头：队头如果是 sending（可能只是超时未回执、worker 仍在发），
        // 绝不越过它发送后面的条目；由 reconcileSendingOutbox 核对台账后再推进。
        const head = this.state.outbox.find((e) => e.state === 'pending' || e.state === 'sending')
        if (!head) break
        if (head.state === 'sending') break
        const entry = head
        if (!this.worker?.connected) break
        entry.state = 'sending'
        entry.attempts = (entry.attempts || 0) + 1
        entry.lastAttemptAt = nowIso()
        this.saveState()
        let res
        try {
          if (entry.destination === 'ai-acceptance') {
            res = await this.sendAiAcceptance(entry.text)
          } else if (entry.origin === 'format-error') {
            // 隔离锁：格式错误回复暂不自动发送，绝不调用旧前台 UI 或切会话。
            res = { ok: false, retryable: false, error: '隔离锁：格式错误提示的旧前台发送路径已停用（待改为纯后台提示）' }
          } else {
            // 隔离锁：旧 worker 的前台 bring_to_front/SendKeys 发送通道停用；保留入站轮询与数据库能力。
            res = { ok: false, retryable: false, error: '隔离锁：旧 worker 前台发送通道已停用' }
          }
        } catch (e) {
          // 连接中断 / 超时：保持 sending，等 worker 恢复后按 replyId 对账（可能是 worker 还在发或已发出）
          this.log(`outbox send transport error for ${entry.id}: ${e?.message || e}`)
          break
        }
        if (!res?.ok && res?.retryable) {
          // 主窗镜像正被用户使用/不在 {{REPLY_GROUP_NAME}}/有草稿：不是失败，保持 pending，等下次定时重试。
          entry.state = 'pending'
          entry.error = null
          entry.lastDeferredAt = nowIso()
          entry.deferReason = String(res?.code || res?.error || 'busy').slice(0, 160)
          this.saveState()
          this.log(`OUTBOX DEFERRED ${entry.id}: ${entry.deferReason}`)
          break
        } else if (res?.ok) {
          entry.state = 'sent'
          entry.sentAt = nowIso()
          entry.echo = res.data?.echo || null
          entry.error = null
          this.state.stats.repliesSent = (this.state.stats.repliesSent || 0) + 1
          this.saveState()
          this.log(`OUTBOX SENT ${entry.id} (turn=${entry.sourceTurn} part=${entry.part}/${entry.parts} chars=${entry.chars} to=${this.config.outputGroupName}) echo=${entry.echo?.key || '?'}`)
        } else {
          entry.state = 'failed'
          entry.error = String(res?.error || 'unknown worker failure').slice(0, 500)
          entry.failedAt = nowIso()
          this.state.stats.failedSends = (this.state.stats.failedSends || 0) + 1
          this.saveState()
          this.log(`OUTBOX FAILED ${entry.id}: ${entry.error}`)
        }
      }
    } finally {
      this.pumpingOutbox = false
      this.trimState()
      this.saveState()
      if (this.pumpingOutboxAgain) {
        this.pumpingOutboxAgain = false
        setTimeout(() => this.pumpOutbox(), 50).unref?.()
      }
    }
  }

  // --------------------------------------------------------------------- tools
  callerAllowed(exec) {
    const id = exec?.agent?.id
    return typeof id === 'string' && id === this.config.sessionId
  }

  callerError(exec, toolName) {
    return new Error(`${toolName} 仅限绑定的 lead 会话（${this.config.sessionId}）调用；当前调用者会话：${exec?.agent?.id || '（无 agent）'}。子智能体/其他会话不能使用微信通道。`)
  }

  snapshotStatus() {
    const st = this.state
    const count = (s) => st.outbox.filter((e) => e.state === s).length
    return {
      ok: true,
      boundSessionId: this.config.sessionId,
      group: this.config.groupName,
      roomId: this.config.roomId,
      worker: {
        connected: !!this.worker?.connected,
        pid: this.worker?.child?.pid ?? null,
        readyAt: this.worker?.lastReadyAt ?? null,
        restarts: this.worker?.restarts ?? 0,
        lastExit: this.worker?.lastExit ?? null,
      },
      outputWindow: this.outputWindowLast,
      mainMirror: this.mainMirrorLast,
      approval: this.approvalInbox?.status?.() || { enabled: false, pending: [], recent: [] },
      lastEventSeq: st.lastEventSeq,
      baselineAt: st.baselineAt,
      inbound: {
        queue: st.queue.map((q) => ({ key: q.key, chars: (q.text || '').length, attempts: q.attempts || 0, receivedAt: q.receivedAt })),
        seen: Object.keys(st.seenInbound).length,
        injected: st.stats.injected || 0,
      },
      outbox: {
        pending: count('pending'),
        sending: count('sending'),
        sent: count('sent'),
        failed: count('failed'),
        pendingItems: st.outbox.filter((e) => e.state === 'pending' || e.state === 'sending').map((e) => ({ id: e.id, state: e.state, turn: e.sourceTurn, part: e.part, parts: e.parts, chars: e.chars, attempts: e.attempts })),
        failedItems: st.outbox.filter((e) => e.state === 'failed').slice(-5).map((e) => ({ id: e.id, turn: e.sourceTurn, error: e.error, failedAt: e.failedAt })),
      },
      activeTurns: Object.values(st.activeTurns).map((t) => ({ turn: t.turn, keys: t.keys, hasLastText: !!t.lastAssistantText, lastAssistantSeq: t.lastAssistantSeq })),
      finishedTurns: Object.values(st.finishedTurns).slice(-5).map((t) => ({ turn: t.turn, reason: t.reason, isWechat: t.isWechat, channel: t.channel || null, channelReason: t.channelReason || null, hasText: t.hasText, textLen: t.textLen, action: t.action, at: t.at })),
      attribution: { wechatMsgIds: Array.isArray(st.wechatMsgIds) ? st.wechatMsgIds.length : 0, voidedMsgIds: this.voidedMsgIdSet ? this.voidedMsgIdSet.size : 0 },
      stats: st.stats,
      workerStatus: this.workerStatusCache?.data ?? null,
      workerOutbound: (() => {
        const recent = Array.isArray(this.workerStatusCache?.data?.outbound_recent) ? this.workerStatusCache.data.outbound_recent : []
        return {
          unverified: recent.filter((o) => o.state === 'unverified').length,
          lateConfirmed: recent.filter((o) => o.late_confirmed).length,
          recent: recent.slice(-5).map((o) => ({
            client_id: o.client_id, kind: o.kind, state: o.state,
            echo: o.echo?.key || null, late_confirmed: !!o.late_confirmed,
            late_confirm_source: o.late_confirm_source || null,
            error: o.error ? String(o.error).slice(0, 140) : null,
          })),
        }
      })(),
      stateFile: this.stateFile,
      logFile: this.logFile,
      now: nowIso(),
    }
  }

  registerTools() {
    let tools
    try { tools = this.ctx?.get?.('tools') } catch { tools = undefined }
    if (!tools || typeof tools.register !== 'function') {
      this.log('tools service unavailable: wechat_send_file / wechat_bridge_status not registered')
      return
    }
    const sendTool = {
      name: 'wechat_send_file',
      description: 'Send local files and/or images to the bound WeChat group 「{{INBOUND_GROUP_NAME}}」 as real WeChat file/image messages, with per-file delivery confirmed by reading the WeChat database back. Use this when the user (who talks to this session through WeChat) should receive a produced artifact. Only the bound lead session may call it; paths must be existing regular files inside the allowed workspace roots; only the bound group can receive them. A call is not retried automatically after an uncertain send.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'One file to send (absolute, or relative to the session working directory).' },
          paths: { type: 'array', items: { type: 'string' }, description: 'Several files to send in order (alternative to path); at most ' + this.config.maxFilesPerCall + '.' },
          message: { type: 'string', description: 'Optional short text sent to the group just before the file(s), e.g. a one-line note about the delivery.' },
        },
        additionalProperties: false,
      },
      timeoutMs: this.config.toolTimeoutMs,
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean' },
            message: { type: 'string' },
            sent: { type: 'array', items: { type: 'object', additionalProperties: true } },
          },
        },
        render: (_args, value) => [{ type: 'text', text: String(value?.message || 'wechat_send_file finished') }],
      },
      execute: async (args, exec) => this.executeSendFile(args, exec),
    }
    const statusTool = {
      name: 'wechat_bridge_status',
      description: 'Read-only status of the WeChat bridge for the bound lead session: bound group/session, worker connectivity, inbound queue, reply outbox and recent finished turns. Only the bound lead session may call it. Use it to diagnose whether WeChat messages can be delivered right now.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      timeoutMs: 30000,
      output: {
        schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, message: { type: 'string' } } },
        render: (_args, value) => [{ type: 'text', text: String(value?.message || JSON.stringify(value)) }],
      },
      execute: async (_args, exec) => this.executeStatus(exec),
    }
    try {
      this.ctx.effect(() => tools.register(sendTool), 'wechat-bridge: tool wechat_send_file')
      this.ctx.effect(() => tools.register(statusTool), 'wechat-bridge: tool wechat_bridge_status')
      this.log('tools registered: wechat_send_file, wechat_bridge_status')
    } catch (e) {
      this.log(`tool registration failed: ${e?.stack || e}`)
    }
  }

  async executeStatus(exec) {
    if (!this.callerAllowed(exec)) throw this.callerError(exec, 'wechat_bridge_status')
    if (this.worker?.connected) {
      try {
        const res = await this.worker.command({ cmd: 'status' }, 15000)
        if (res?.ok) this.workerStatusCache = { at: nowIso(), data: res.data }
      } catch (e) { this.log(`status tool: worker status failed: ${e?.message || e}`) }
    }
    const snap = this.snapshotStatus()
    snap.message = JSON.stringify(snap, null, 1)
    return snap
  }

  resolveAllowedFile(rawPath, exec) {
    const c = this.config
    const base = exec?.agent?.session?.header?.cwd || c.workspaceRoot
    if (typeof rawPath !== 'string' || !rawPath.trim()) return { error: 'path 必须是非空字符串' }
    let abs = path.isAbsolute(rawPath) ? path.normalize(rawPath) : path.resolve(base, rawPath)
    let real
    try {
      real = fs.realpathSync.native ? fs.realpathSync.native(abs) : fs.realpathSync(abs)
    } catch {
      return { error: `文件不存在或无法访问：${rawPath}` }
    }
    let roots = []
    for (const r of c.allowedRoots) {
      try { roots.push(fs.realpathSync.native ? fs.realpathSync.native(r) : fs.realpathSync(r)) } catch { /* ignore missing root */ }
    }
    let inside = false
    for (const root of roots) {
      const rel = path.relative(root, real)
      if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) { inside = true; break }
    }
    if (!inside) return { error: `路径越界：${rawPath} 不在允许发送的目录内（${c.allowedRoots.join('; ')}）` }
    let stat
    try { stat = fs.statSync(real) } catch { return { error: `文件不存在或无法访问：${rawPath}` } }
    if (!stat.isFile()) return { error: `不是普通文件：${rawPath}` }
    const maxBytes = c.maxFileMB * 1024 * 1024
    if (stat.size > maxBytes) return { error: `文件过大：${rawPath}（${(stat.size / 1048576).toFixed(1)} MB，上限 ${c.maxFileMB} MB）` }
    const name = path.basename(real)
    const ext = path.extname(name).toLowerCase()
    const kind = IMAGE_EXTS.has(ext) ? 'image' : 'file'
    return { abs: real, name, kind, size: stat.size }
  }

  async executeSendFile(args, exec) {
    if (!this.callerAllowed(exec)) throw this.callerError(exec, 'wechat_send_file')
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('wechat_send_file: 参数必须是对象 {path?, paths?, message?}')
    const allowedKeys = new Set(['path', 'paths', 'message'])
    for (const k of Object.keys(args)) if (!allowedKeys.has(k)) throw new Error(`wechat_send_file: 未知参数 ${k}`)
    const rawList = []
    if (args.path !== undefined) rawList.push(args.path)
    if (args.paths !== undefined) {
      if (!Array.isArray(args.paths)) throw new Error('wechat_send_file: paths 必须是字符串数组')
      rawList.push(...args.paths)
    }
    if (rawList.length === 0) throw new Error('wechat_send_file: 需提供 path 或 paths 之一')
    if (rawList.length > this.config.maxFilesPerCall) throw new Error(`wechat_send_file: 一次最多发送 ${this.config.maxFilesPerCall} 个文件（收到 ${rawList.length} 个）`)
    if (args.message !== undefined && typeof args.message !== 'string') throw new Error('wechat_send_file: message 必须是字符串')
    const note = typeof args.message === 'string' ? args.message.trim() : ''
    if (note.length > 1000) throw new Error('wechat_send_file: message 过长（上限 1000 字符）')
    if (!this.worker?.connected) throw new Error('wechat_send_file: 微信 worker 尚未连接/正在重启，稍后再试；本次未发送任何内容。')

    // 先校验全部路径，任何一个不合法整批不发送（避免半途才发现越界）
    const targets = []
    for (const rp of rawList) {
      const r = this.resolveAllowedFile(rp, exec)
      if (r.error) throw new Error(`wechat_send_file: ${r.error}`)
      targets.push(r)
    }

    const sent = []
    if (note) {
      try {
        const res = await this.worker.command({
          cmd: 'send_text', text: note,
          meta: { replyId: `tool-note-${randomUUID().slice(0, 8)}`, origin: 'tool-note' },
        }, this.config.sendTimeoutMs)
        if (res?.ok) {
          sent.push({ name: '(文字说明)', kind: 'text', ok: true, echo: res.data?.echo || null })
        } else {
          sent.push({ name: '(文字说明)', kind: 'text', ok: false, error: res?.error || 'send failed' })
        }
      } catch (e) {
        sent.push({ name: '(文字说明)', kind: 'text', ok: false, error: `worker error: ${e?.message || e}` })
      }
    }
    for (const t of targets) {
      let res
      try {
        res = await this.worker.command({
          cmd: t.kind === 'image' ? 'send_image' : 'send_file',
          path: t.abs,
          meta: { replyId: `tool-${t.kind}-${randomUUID().slice(0, 8)}`, origin: 'tool' },
        }, this.config.fileSendTimeoutMs)
      } catch (e) {
        res = { ok: false, error: `worker/transport error: ${e?.message || e}` }
      }
      if (res?.ok) {
        sent.push({ name: t.name, kind: t.kind, size: t.size, ok: true, echo: res.data?.echo || null })
        this.log(`TOOL SENT ${t.kind} ${t.name} (${t.size}B) echo=${res.data?.echo?.key || '?'}`)
      } else {
        sent.push({ name: t.name, kind: t.kind, size: t.size, ok: false, error: res?.error || 'send failed' })
        this.log(`TOOL FAILED ${t.kind} ${t.name}: ${res?.error}`)
      }
    }
    const files = sent.filter((s) => s.kind !== 'text')
    const noteRes = sent.find((s) => s.kind === 'text')
    const okFiles = files.filter((s) => s.ok).length
    const allOk = files.every((s) => s.ok) && (!note || (noteRes && noteRes.ok))
    const lines = []
    lines.push(`${allOk ? '✅ 已送达' : '⚠️ 部分/全部未送达'}：微信群「${this.config.groupName}」— 文件 ${okFiles}/${files.length} 成功${note ? `，文字说明${noteRes?.ok ? '已发送' : '发送失败'}` : ''}（均以微信数据库回读确认为准）`)
    for (const s of sent) {
      if (s.ok) lines.push(`- ${s.kind === 'image' ? '图片' : s.kind === 'text' ? '文字说明' : '文件'} ${s.name}：已确认，回声 seq=${s.echo?.seq ?? '?'} local_id=${s.echo?.local_id ?? '?'} shard=${s.echo?.shard ?? '?'}`)
      else lines.push(`- ${s.kind === 'image' ? '图片' : s.kind === 'text' ? '文字说明' : '文件'} ${s.name}：失败 — ${String(s.error || '未知错误').slice(0, 300)}`)
    }
    if (!allOk) lines.push('未自动重试失败/未确认的发送，以免重复。视频可能因转码/落库延迟暂未回读到，worker 稍后（约 60 分钟内）回读到匹配回声会自动记为已确认（late-confirmed）；请先查 wechat_bridge_status 或 bridge/logs/worker.log，不要手工重发。')
    return { ok: allOk, group: this.config.groupName, roomId: this.config.roomId, sent, message: lines.join('\n') }
  }
}

// ---------------------------------------------------------------------------
// 额外对话框路由（110 → 11 号主对话）。每个代号独立的会话基线/队列/入站归属，
// 出站复用 Bridge 的 outbox 与主号独立输出窗；100 仍走原来的单会话逻辑。
// ---------------------------------------------------------------------------
class DialogRelay {
  constructor(bridge, { code, sessionId }) {
    this.bridge = bridge
    this.ctx = bridge.ctx
    this.config = bridge.config
    this.code = String(code)
    this.sessionId = sessionId
    const dir = path.join(this.config.stateDir, 'plugin')
    this.stateFile = path.join(dir, `dialog-${this.code}.json`)
    try {
      if (fs.existsSync(this.stateFile)) {
        const prev = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'))
        if (prev?.sessionId !== sessionId) this.stateFile = path.join(dir, `dialog-${this.code}-${sha1(sessionId).slice(0, 10)}.json`)
      } else if (fs.existsSync(dir)) {
        // 改号后保留原状态（队列/基线/去重）；按 sessionId 找回旧的 dialog-<旧号>.json。
        const old = fs.readdirSync(dir).filter((n) => /^dialog-.*\.json$/.test(n)).map((n) => path.join(dir, n))
          .find((p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8'))?.sessionId === sessionId } catch { return false } })
        if (old) this.stateFile = old
      }
    } catch { /* 命名冲突由 loadState 的 sessionId 校验兜底 */ }
    this.state = null
    this.attributor = null
    this.attributorSeeded = false
    this.wechatMsgIds = new Set()
    this.pumping = false
    this.disposed = false
  }

  log(msg) { this.bridge.log(`[dialog ${this.code}] ${msg}`) }

  setCode(code) {
    this.code = String(code)
    if (this.state) { this.state.code = this.code; this.saveState() }
  }

  /** 归档只停路由/取消待执行任务；删除同样先停，墓碑清理由受保护命令完成。状态文件留作恢复。 */
  retire(status) {
    if (this.disposed) return
    this.disposed = true
    const st = this.state
    const bridgeState = this.bridge.state
    let droppedInbound = 0
    let droppedOutbox = 0
    if (st) {
      for (const item of st.queue || []) {
        const info = bridgeState?.seenInbound?.[item.key]
        if (info) { info.state = 'cancelled-dialog-' + status; info.at = nowIso() }
        droppedInbound++
      }
      st.queue = []
      st.activeTurns = {}
      st.currentTurn = null
      this.saveState()
    }
    if (bridgeState) {
      const kept = []
      for (const e of bridgeState.outbox) {
        if (String(e.routeCode || '') === this.code && e.state === 'pending') droppedOutbox++
        else kept.push(e)
      }
      bridgeState.outbox = kept
      this.bridge.saveState()
    }
    this.log(`ROUTE retired status=${status}; cancelled inbound=${droppedInbound} pendingOutbox=${droppedOutbox}; sending-if-any waits for confirmation`)
  }

  loadState() {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true })
    let st = null
    if (fs.existsSync(this.stateFile)) {
      try { st = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) } catch { st = null }
    }
    if (!st || typeof st !== 'object') st = { version: 1, code: this.code, sessionId: this.sessionId, createdAt: nowIso() }
    if (st.sessionId !== this.sessionId) {
      const old = `${this.stateFile}.other-session-${Date.now()}`
      try { fs.copyFileSync(this.stateFile, old) } catch { /* ignore */ }
      st = { version: 1, code: this.code, sessionId: this.sessionId, createdAt: nowIso() }
    }
    const base = { lastEventSeq: null, baselineAt: null, currentTurn: null, queue: [], activeTurns: {}, finishedTurns: {}, repliedTurns: {}, msgIndex: {}, wechatMsgIds: [], stats: { injected: 0 } }
    for (const [k, v] of Object.entries(base)) if (st[k] === undefined) st[k] = v
    this.state = st
    this.log(`state loaded: session=${this.sessionId} lastEventSeq=${st.lastEventSeq} queue=${st.queue.length} wechatMsgIds=${st.wechatMsgIds.length}`)
  }

  saveState() {
    if (!this.state) return
    try {
      this.state.updatedAt = nowIso()
      atomicWriteJson(this.stateFile, this.state)
    } catch (e) { this.log(`saveState failed: ${e?.message || e}`) }
  }

  start() {
    this.loadState()
    this.initAttributor()
    setTimeout(() => this.initTracking(), 60).unref?.()
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    try { this.saveState() } catch { /* ignore */ }
  }

  initAttributor() {
    const st = this.state || {}
    const wechat = new Set()
    for (const id of Array.isArray(st.wechatMsgIds) ? st.wechatMsgIds : []) if (id) wechat.add(String(id))
    for (const id of Object.keys(st.msgIndex || {})) if (id) wechat.add(String(id))
    this.wechatMsgIds = wechat
    this.attributor = new SourceAttributor({ wechatMsgIds: wechat })
    this.attributorSeeded = false
  }

  rememberWechat(msgId) {
    if (!msgId) return
    this.wechatMsgIds.add(String(msgId))
    this.attributor?.rememberWechat(msgId)
    const st = this.state
    if (st && !st.wechatMsgIds.includes(msgId)) {
      st.wechatMsgIds.push(msgId)
      if (st.wechatMsgIds.length > 5000) st.wechatMsgIds = st.wechatMsgIds.slice(-5000)
    }
  }

  initTracking() {
    if (this.disposed) return
    let agent
    try { agent = this.ctx?.get?.('agents')?.get?.(this.sessionId) } catch (e) { this.log(`agents.get failed: ${e?.message || e}`) }
    if (!agent) {
      this.log('no live agent yet; baseline deferred until first inbound')
      return
    }
    try { this.syncAgentSession(agent, 'startup') } catch (e) { this.log(`syncAgentSession failed: ${e?.stack || e}`) }
  }

  seedAttribution(agent) {
    if (this.attributorSeeded || !this.attributor) return
    this.attributorSeeded = true
    try {
      const raw = typeof agent?.session?.snapshotEvents === 'function' ? (agent.session.snapshotEvents() || []) : []
      const cutoff = typeof this.state.lastEventSeq === 'number' ? this.state.lastEventSeq : -1
      let n = 0
      for (const ev of raw.filter((x) => x && typeof x.seq === 'number').sort((a, b) => a.seq - b.seq)) {
        if (ev.seq > cutoff) break
        this.attributor.ingest(ev)
        n++
      }
      this.log(`attribution seeded: ${n} event(s) <= seq ${cutoff}`)
    } catch (e) { this.log(`seed attribution failed: ${e?.message || e}`) }
  }

  syncAgentSession(agent, why) {
    const session = agent?.session
    if (!session) return
    this.bridge.titleWaitLive.delete(this.sessionId)
    const rec = Object.values(this.bridge.registryDoc?.dialogs || {}).find((r) => r.sessionId === this.sessionId && r.status === 'active')
    if (rec && rec.titleStatus !== 'synced') this.bridge.scheduleTitleSync(session, 0)
    const nextSeq = Number(session.seq)
    if (this.state.lastEventSeq === null || typeof this.state.lastEventSeq !== 'number') {
      const base = Number.isFinite(nextSeq) ? Math.max(-1, nextSeq - 1) : -1
      this.state.lastEventSeq = base
      this.state.baselineAt = nowIso()
      this.saveState()
      this.seedAttribution(agent)
      this.log(`baseline set (${why}) at seq ${base} (session.seq=${nextSeq}); older history not replayed`)
      return
    }
    this.seedAttribution(agent)
    if (Number.isFinite(nextSeq) && this.state.lastEventSeq < nextSeq - 1 && typeof session.snapshotEvents === 'function') {
      const ordered = (session.snapshotEvents() || []).filter((ev) => ev && typeof ev.seq === 'number').sort((a, b) => a.seq - b.seq)
      let n = 0
      for (const ev of ordered) {
        if (ev.seq <= this.state.lastEventSeq) continue
        this.processEvent(ev)
        this.state.lastEventSeq = ev.seq
        n++
      }
      if (n > 0) { this.saveState(); this.log(`catch-up(${why}): processed ${n} event(s) to seq ${this.state.lastEventSeq}`) }
    }
  }

  async ensureAgent() {
    const agents = this.ctx?.get?.('agents')
    let agent = agents?.get?.(this.sessionId)
    if (agent) { this.syncAgentSession(agent, 'live'); return agent }
    this.log('route session has no live agent; resolving via sessionController ...')
    const sc = this.ctx?.get?.('sessionController')
    if (sc && typeof sc.resolveAgent === 'function') {
      const res = await sc.resolveAgent(this.sessionId)
      agent = res?.agent
      if (!agent) throw new Error(`resolveAgent failed: ${JSON.stringify(res?.error ?? res).slice(0, 200)}`)
    } else if (agents?.resume) {
      const handle = await agents.resume({ resumeSessionId: this.sessionId })
      agent = handle.agent
    } else throw new Error('agents/sessionController service unavailable')
    this.syncAgentSession(agent, 'resume')
    this.bridge.titleWaitLive.delete(this.sessionId)
    this.bridge.scheduleTitleSync(agent.session, 0)
    return agent
  }

  accept(msg, parsed, attachments) {
    const item = {
      key: msg.key, text: parsed.content, code: parsed.code, codeFlag: parsed.flag, type: String(msg.type || '文本'),
      seq: msg.seq, localId: msg.local_id, shard: msg.shard, createTime: msg.create_time, senderId: msg.sender_id,
      receivedAt: nowIso(), attempts: 0, attachments: attachments || [],
      replyPolicy: parsed.flag === 'B' ? 'dsh-only' : 'wechat-after-review',
    }
    this.state.queue.push(item)
    this.saveState()
    this.log(`INBOUND queued: key=${item.key} code=${item.codeFlag}${item.code} chars=${item.text.length} attachments=${item.attachments.length} replyPolicy=${item.replyPolicy}`)
    setImmediate(() => { this.pumpInbound() })
  }

  async pumpInbound() {
    if (this.pumping || this.disposed) return
    this.pumping = true
    try {
      while (!this.disposed && this.state.queue.length > 0) {
        const st = this.state
        const item = st.queue[0]
        let agent
        try { agent = await this.ensureAgent() } catch (e) {
          item.attempts = (item.attempts || 0) + 1
          item.lastError = String(e?.message || e).slice(0, 300)
          this.saveState()
          this.log(`ensureAgent failed for ${item.key} attempt ${item.attempts}: ${item.lastError}`)
          if (item.attempts >= 5) {
            st.queue.shift()
            this.bridge.state.seenInbound[item.key] = { ...(this.bridge.state.seenInbound[item.key] || {}), state: 'failed', error: `ensureAgent: ${item.lastError}`, at: nowIso() }
            this.bridge.saveState()
            this.bridge.notifyFailure(`无法打开 ${this.code} 号对话会话（${this.sessionId}），这条微信消息未能送入。请稍后重发。`)
            continue
          }
          setTimeout(() => { this.pumpInbound() }, 8000).unref?.()
          break
        }
        const msgId = this.bridge.msgIdFor(item.key)
        let alreadyInLog = false
        try {
          if (typeof agent.session?.snapshotEvents === 'function') alreadyInLog = (agent.session.snapshotEvents() || []).some((ev) => ev?.type === 'user/message' && ev.data?.id === msgId)
        } catch { /* ignore */ }
        if (alreadyInLog) {
          this.log(`inbound ${item.key} already present as ${msgId}; not injecting again`)
          st.queue.shift()
          const info = this.bridge.state.seenInbound[item.key]
          if (info) { info.state = 'injected'; info.turn = null; delete info.attachments }
          st.stats.injected = (st.stats.injected || 0) + 1
          this.saveState(); this.bridge.saveState()
          continue
        }
        item.code = String(this.code)
        const text = this.bridge.buildInboundText(item)
        const message = deepFreeze({ id: msgId, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
        st.msgIndex[msgId] = item.key
        this.rememberWechat(msgId)
        this.saveState()
        try { agent.followup(message) } catch (e) {
          item.attempts = (item.attempts || 0) + 1
          item.lastError = String(e?.message || e).slice(0, 300)
          this.saveState()
          this.log(`followup failed for ${item.key} attempt ${item.attempts}: ${item.lastError}`)
          if (item.attempts >= 3) {
            st.queue.shift()
            const info = this.bridge.state.seenInbound[item.key]
            if (info) { info.state = 'failed'; info.error = `followup: ${item.lastError}` }
            this.bridge.saveState()
            this.bridge.notifyFailure(`把微信消息送入 ${this.code} 号对话失败：${item.lastError}`)
            continue
          }
          setTimeout(() => { this.pumpInbound() }, 5000).unref?.()
          break
        }
        st.queue.shift()
        st.stats.injected = (st.stats.injected || 0) + 1
        const info = this.bridge.state.seenInbound[item.key]
        if (info) { info.state = 'injected'; info.msgId = msgId; info.turn = null; delete info.attachments }
        this.bridge.saveState()
        this.saveState()
        this.log(`INJECTED inbound -> session ${this.sessionId}: key=${item.key} msgId=${msgId} code=${item.codeFlag}${item.code} chars=${text.length}`)
      }
    } catch (e) {
      this.log(`pumpInbound crashed: ${e?.stack || e}`)
    } finally {
      this.pumping = false
    }
  }

  activeTurn(turn) {
    const st = this.state
    if (!st.activeTurns[turn]) st.activeTurns[turn] = { turn, keys: [], msgIds: [], lastAssistantSeq: 0, lastAssistantText: '', startedAt: nowIso(), noWechatReply: false,
      replyCode: String(this.code) }
    return st.activeTurns[turn]
  }

  onSessionEvent(session, event) {
    if (this.disposed || !session || session.id !== this.sessionId) return
    if (!event || typeof event.seq !== 'number') return
    const st = this.state
    if (!st || st.lastEventSeq === null || typeof st.lastEventSeq !== 'number') return
    if (event.seq <= st.lastEventSeq) return
    try { this.processEvent(event) } catch (e) { this.log(`processEvent(${event.type}#${event.seq}) failed: ${e?.stack || e}`) }
    st.lastEventSeq = event.seq
    this.saveState()
  }

  processEvent(event) {
    const st = this.state
    try { this.attributor?.ingest(event) } catch (e) { this.log(`attributor.ingest failed: ${e?.message || e}`) }
    switch (event.type) {
      case 'turn/start': {
        const turn = event.data?.turn
        if (turn === undefined) break
        st.currentTurn = turn
        this.activeTurn(turn)
        break
      }
      case 'user/message': {
        const id = event.data?.id
        if (!id) break
        const key = st.msgIndex[id]
        if (!key) break
        const turn = st.currentTurn
        if (turn === null || turn === undefined) break
        const t = this.activeTurn(turn)
        if (!t.keys.includes(key)) t.keys.push(key)
        if (!t.msgIds.includes(id)) t.msgIds.push(id)
        const info = this.bridge.state.seenInbound[key]
        if (info) { info.turn = turn; info.state = 'in-turn'; if (info.replyPolicy === 'dsh-only') t.noWechatReply = true }
        this.log(`user/message admitted: wechatKey=${key} msgId=${id} -> turn ${turn} noWechatReply=${t.noWechatReply}`)
        break
      }
      case 'assistant/message': {
        const turn = event.data?.turn
        if (turn === undefined) break
        const content = event.data?.message?.content
        const text = Array.isArray(content) ? content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim() : ''
        const t = this.activeTurn(turn)
        t.lastAssistantSeq = event.seq
        t.lastAssistantText = text
        break
      }
      case 'turn/end': this.finalizeTurn(event); break
      default: break
    }
  }

  finalizeTurn(event) {
    const st = this.state
    const turn = event.data?.turn
    if (turn === undefined) return
    const reason = event.data?.reason || {}
    const reasonKind = typeof reason === 'string' ? reason : (reason.kind || 'unknown')
    const t = st.activeTurns[turn] || { turn, keys: [], msgIds: [], lastAssistantText: '' }
    delete st.activeTurns[turn]
    if (st.currentTurn === turn) st.currentTurn = null
    let attr
    try { attr = this.attributor ? this.attributor.attributeTurn(turn) : { channel: CHANNEL.UNKNOWN, reason: 'no-attributor', detail: '' } } catch (e) { attr = { channel: CHANNEL.UNKNOWN, reason: 'attributor-error', detail: String(e?.message || e) } }
    const channel = attr.channel || CHANNEL.UNKNOWN
    const isWechat = channel === CHANNEL.WECHAT
    const noWechatReply = !!t.noWechatReply
    const finalText = String(t.lastAssistantText || '').trim()
    const replyCode = String(t.replyCode || this.code)
    const fin = { turn, reason: reasonKind, isWechat, noWechatReply, channel, channelReason: attr.reason || '', wechatKeys: [...(t.keys || [])], hasText: !!finalText, textLen: finalText.length, at: nowIso(), action: 'none' }
    st.finishedTurns[turn] = fin
    this.log(`turn/end turn=${turn} reason=${reasonKind} channel=${channel} why=${attr.reason || '?'} isWechat=${isWechat} noWechatReply=${noWechatReply} keys=${(t.keys || []).length} finalTextLen=${finalText.length}`)
    if (reasonKind === 'completed' || reasonKind === 'max-tokens') {
      if (finalText) {
        if (isWechat && !noWechatReply) {
          if (this.bridge.mainStatus !== 'active') {
            fin.action = 'suppressed-output-unavailable'
            this.log(`turn ${turn} NOT sent to WeChat: output main dialog status=${this.bridge.mainStatus}`)
          } else {
            const r = this.bridge.enqueueReply(finalText, turn, { origin: 'turn-reply', destination: 'ai-acceptance', routeCode: replyCode })
            fin.action = r === 'queued' ? 'reply-queued' : `reply-${r}`
          }
        } else if (noWechatReply) {
          fin.action = 'suppressed-dsh-only'
          this.log(`turn ${turn} NOT sent to WeChat: B${replyCode} says DSH-only reply`)
        } else {
          fin.action = `suppressed-${channel}`
          this.log(`turn ${turn} NOT sent to WeChat: channel=${channel} why=${attr.reason || '?'}`)
        }
      } else fin.action = 'no-visible-text'
    } else if (reasonKind === 'forked') {
      fin.action = 'ignored-fork'
    } else if (isWechat && !noWechatReply && this.bridge.mainStatus === 'active') {
      const notice = `【{{INBOUND_GROUP_NAME}}通道】你发给 ${replyCode} 号对话的消息已收到，但这一轮未正常完成（${reasonKind}），这次没有拿到最终答复。请稍后重发再试。`
      const r = this.bridge.enqueueReply(notice, turn, { origin: 'failure-notice', destination: 'ai-acceptance', routeCode: replyCode })
      fin.action = r === 'queued' ? 'notice-queued' : `notice-${r}`
    } else fin.action = `ignored-${channel}-failure`
    // 裁剪
    const ft = Object.keys(st.finishedTurns)
    if (ft.length > 100) for (const k of ft.slice(0, ft.length - 100)) delete st.finishedTurns[k]
    const rt = Object.keys(st.repliedTurns)
    if (rt.length > 200) for (const k of rt.slice(0, rt.length - 200)) delete st.repliedTurns[k]
    this.saveState()
    this.bridge.schedulePumpOutbox()
  }
}

// ---------------------------------------------------------------------------
// Cordis entry
// ---------------------------------------------------------------------------
export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig)
  let bridge
  try {
    bridge = new Bridge(ctx, config)
    bridge.start()
  } catch (e) {
    // 插件自身故障不能拖垮宿主；尽量记到文件
    try {
      fs.mkdirSync(config.logDir, { recursive: true })
      fs.appendFileSync(path.join(config.logDir, 'plugin.log'), `${new Date().toISOString()} [wechat-bridge] FATAL apply: ${e?.stack || e}\n`, 'utf8')
    } catch { /* ignore */ }
    try { ctx?.logger?.error?.(`wechat-bridge fatal: ${e?.stack || e}`) } catch { /* ignore */ }
  }
  return bridge
}

// 供本地单测/回放使用（Cordis 插件入口仍然只是 apply；额外命名导出不影响加载）。
export { Bridge, DialogRelay, emptyState, resolveConfig, parseInboundCode, normalizeDialogCode, matchesReplyCode, isHumanTopLevelSession, estimatedTitleWidth }
