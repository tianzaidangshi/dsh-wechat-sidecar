/**
 * 微信审批信箱（V2.2 后续能力）：只处理 DSH 正式工具/权限审批，不点桌面控件、不读取截图。
 *
 * A 类（本轮最终答复应回微信）：宿主前置应答者直接接管，微信不限时等待。
 * B 类/桌面UI：先让原生桌面 UI 应答；宿主同时持有同一请求。超过设定延迟仍无结果，才补发微信，
 * 此时桌面与微信都可回答，先给出有效结果者生效；微信先答时只撤销桌面这一路的表现等待（代理取消信号）。
 *
 * 微信格式（同一条消息内可包含多个 F 请求，每个 F 独立、一次性、永不复用序号）：
 *   E110
 *   F1:同意
 *   F2:拒绝
 *   F3:我的意见。
 */
import fs from 'node:fs'
import path from 'node:path'

export const ALLOW_WORDS = Object.freeze(['同意', '可以', '允许', '准', '批准', '放行'])
export const DENY_WORDS = Object.freeze(['拒绝', '不同意', '不可以', '不行', '不准', '驳回', '不要', '禁止'])
export const CANCEL_WORDS = Object.freeze(['取消', '撤回', '算了'])
const ACTION_OUTCOMES = new Map([
  ...ALLOW_WORDS.map((w) => [w, 'allowed-once']),
  ...DENY_WORDS.map((w) => [w, 'rejected']),
  ...CANCEL_WORDS.map((w) => [w, 'cancelled']),
])
const EDGE_PUNCT = /[\s,，。.、:：;；!！~～#]+/g
const MAX_F = 999999
const MAX_NOTICE_REASON = 420
const DEFAULT_MIRROR_DELAY_MS = 3600000
const DEFAULT_NOTICE_FAILOVER_MS = 30000
const OUTCOME_ZH = {
  'allowed-once': '已同意（仅本次）',
  rejected: '已拒绝',
  cancelled: '已取消',
  unavailable: '不可用，未批准',
}

export function canonicalApprovalText(text) {
  return String(text ?? '').normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\r\n?/g, '\n').trim()
}

/** 只接受绑定主号本人：数据库里的发件人必须是本登录账号，不能用昵称或消息文本充当身份。 */
export function approvalSenderIsOwner(msg, config) {
  if (!msg || String(msg.type || '') !== '文本') return false
  if (!config?.roomId || msg.roomId !== config.roomId) return false
  if (Number(msg.sender_id || 0) !== 2) return false
  if (!config.selfWxid || !msg.sender_username || msg.sender_username !== config.selfWxid) return false
  if (msg.selfWxid && msg.selfWxid !== config.selfWxid) return false
  return true
}

/** 一段正文必须整段恰好是动作词表中的一个词；问句、条件、混合和复合否定不猜。 */
export function classifyApprovalAction(rawText) {
  const canonical = canonicalApprovalText(rawText)
  if (!canonical || canonical.includes('\n')) return null
  const word = canonical.replace(EDGE_PUNCT, '').replace(/\s+/g, '')
  return ACTION_OUTCOMES.get(word) || null
}

export function formatRequestHeader(code) {
  return `E${Number(code)}`
}

export function formatRequestToken(code, seq) {
  return `${formatRequestHeader(code)}F${Number(seq)}`
}

/** 解析一条微信回复：首行 E<代号>，其后每个非空行必须是一条 F<序号>:正文。语法错误整条不执行。 */
export function parseApprovalReply(rawText) {
  const raw = String(rawText ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const lines = raw.split('\n')
  let hi = 0
  while (hi < lines.length && !lines[hi].trim()) hi++
  if (hi >= lines.length) return { status: 'none' }
  const h = /^E([0-9]{1,4})$/i.exec(lines[hi].trim())
  if (!h) return { status: 'none' }
  const code = Number(h[1])
  if (!Number.isInteger(code) || code < 1 || code > 9999) return { status: 'invalid-envelope' }
  const header = formatRequestHeader(code)
  const items = []
  const invalid = []
  for (const line of lines.slice(hi + 1)) {
    if (!line.trim()) continue
    const textLine = line.trim()
    const m = /^F([0-9]{1,6})\s*[:：]\s*(.+?)\s*$/i.exec(textLine)
    if (!m) { invalid.push(textLine.slice(0, 80)); continue }
    const seq = Number(m[1])
    if (!Number.isInteger(seq) || seq < 1 || seq > MAX_F) { invalid.push(textLine.slice(0, 80)); continue }
    const body = m[2].trim()
    if (!body) { invalid.push(textLine.slice(0, 80)); continue }
    items.push({ seq, key: `F${seq}`, token: formatRequestToken(code, seq), body, outcome: classifyApprovalAction(body) })
  }
  if (invalid.length) return { status: 'invalid', code: String(code), header, invalid }
  if (items.length === 0) return { status: 'empty', code: String(code), header }
  const seen = new Set()
  for (const it of items) { if (seen.has(it.seq)) return { status: 'invalid', code: String(code), header, invalid: [`F${it.seq}重复`] }; seen.add(it.seq) }
  return { status: 'batch', code: String(code), header, items }
}

export function sanitizeToolName(value) {
  return String(value ?? '未知工具').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || '未知工具'
}

/** 原因摘要只保留可读短线，不发调用参数、不把链接和常见凭据样式原样贴到微信。 */
export function summarizeApprovalReason(value, max = MAX_NOTICE_REASON) {
  let t = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!t) return ''
  t = t.replace(/https?:\/\/\S+/gi, '[链接已省略]')
  t = t.replace(/\b(Bearer)\s+[A-Za-z0-9._~+\/-]+/gi, '$1 [凭据已省略]')
  t = t.replace(/\b(password|passwd|pwd|token|secret|api[_-]?key|authorization)\s*[:=]\s*\S+/gi, '$1=[已省略]')
  const chars = Array.from(t)
  return chars.length > max ? chars.slice(0, max).join('') + '…' : t
}

/** 紧凑型输出：首行公共 E<代号>，每条请求一行 F<序号>:正文。 */
export function approvalNoticeText(row) {
  const pieces = [`审批请求｜${row.code}号对话`, `工具 ${sanitizeToolName(row.toolName)}`]
  if (row.reasonSummary) pieces.push(`原因 ${row.reasonSummary}`)
  pieces.push(`请在本消息的首行 ${row.header} 下回复 ${row.key}:同意 或 ${row.key}:拒绝；其他文字只记录为你的判断`)
  return `${row.header}\n${row.key}:${pieces.join('｜')}`
}

export function approvalHintText(kind, row) {
  const header = row?.header || 'E110'; const key = row?.key || 'F1'
  const body = ({
    format: `未执行：请在首行 ${header} 下逐行写 ${key}:同意、${key}:拒绝或${key}:你的判断。`,
    missingHeader: `未执行：缺少首行请求组编号。请写 ${header}，换行后写 ${key}:同意 或 ${key}:拒绝。`,
    custom: '已收到你的判断并原样记录，但正式工具审批不会按自定义文字自动放行或执行；请求仍在等待。要直接决定，请回复明确的同意、拒绝或取消。',
    stale: '这条回复早于本次审批通知，已忽略；请针对最新通知重新回复。',
    ended: '该请求编号不存在、已处理或已过期，未执行任何操作。',
    invalid: '消息格式不完整，本消息中的任何条目都没有执行；请每个非空行使用 F编号:正文。',
  })[kind] || ''
  return `${header}\n${key}:${body}`
}

function parseToken(token) {
  const m = /^E([0-9]+)F([0-9]+)$/i.exec(String(token || ''))
  if (!m) return { header: 'E110', key: 'F1', token: '' }
  const code = Number(m[1]); const seq = Number(m[2])
  return { header: formatRequestHeader(code), key: `F${seq}`, token: formatRequestToken(code, seq) }
}

function deferred() { let resolve; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }

export class ApprovalInbox {
  constructor(bridge, opts = {}) {
    this.bridge = bridge
    this.config = bridge.config || {}
    this.log = (m) => this.bridge.log(`[approval] ${m}`)
    this.file = path.join(this.config.stateDir, 'plugin', 'approval-inbox.json')
    this.settingsFile = path.join(this.config.stateDir, 'plugin', 'approval-settings.json')
    this.noticePollMs = Math.max(1, Number(opts.noticePollMs ?? 100))
    this.noticeFailoverMs = Math.max(10, Number(opts.noticeFailoverMs ?? this.config.approvalNoticeFailoverMs ?? DEFAULT_NOTICE_FAILOVER_MS))
    this._mirrorDelayOverride = opts.mirrorDelayMs
    this._originForOverride = opts.originForSession
    this.rows = new Map()
    this.activeByToken = new Map()
    this.sequences = new Map()
    this.consumedKeys = new Set()
    this.askedBySession = new Map()
    this.nativePending = new Map()
    this.offAnswerer = null
    this.disposed = false
    this.started = false
    this._load()
  }

  // ------------------------------------------------------------------ storage
  _diskRow(r) {
    const keys = ['token', 'header', 'key', 'seq', 'origin', 'requestId', 'sessionId', 'code', 'toolName', 'reasonSummary', 'state', 'noticeOutId', 'noticeState', 'noticeEchoSeq', 'createdAt', 'answeredAt', 'answeredVia', 'answeredMessageKey', 'outcome', 'decidedAt', 'finalOutcome', 'customJudgment', 'customAt', 'customMessageKey']
    const out = {}
    for (const k of keys) if (r[k] !== undefined && r[k] !== null) out[k] = r[k]
    return out
  }

  _load() {
    try {
      if (!fs.existsSync(this.file)) return
      const obj = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      let changed = false
      for (const [code, seq] of Object.entries(obj?.sequences || {})) {
        const n = Number(seq); if (Number.isInteger(n) && n >= 0) this.sequences.set(String(Number(code)), n)
      }
      for (const key of Array.isArray(obj?.consumedKeys) ? obj.consumedKeys : []) if (typeof key === 'string' && key) this.consumedKeys.add(key)
      for (const raw of Array.isArray(obj?.records) ? obj.records : []) {
        if (!raw || typeof raw.token !== 'string') continue
        const row = { ...raw }
        if (row.state === 'waiting') { row.state = 'expired'; row.delegateReason = 'plugin-restart'; row.expiredAt = new Date().toISOString(); changed = true }
        const tm = /^E([0-9]+)F([0-9]+)$/i.exec(row.token || '')
        if (tm) {
          const c = String(Number(tm[1])); this.sequences.set(c, Math.max(this.sequences.get(c) || 0, Number(tm[2])))
          if (!row.header) row.header = `E${c}`; if (!row.key) row.key = `F${Number(tm[2])}`; changed = true
        }
        this.rows.set(row.token, row)
      }
      if (obj?.version !== 3) changed = true
      if (changed) this._save()
    } catch (e) { this.log(`load ignored unreadable state: ${String(e?.message || e).slice(0, 180)}`) }
  }

  _save() {
    try {
      while (this.rows.size > 300) {
        const oldest = [...this.rows.values()].filter((r) => r.state !== 'waiting').sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0]
        if (!oldest) break
        this.rows.delete(oldest.token)
      }
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      fs.writeFileSync(tmp, JSON.stringify({ version: 3, updatedAt: new Date().toISOString(), sequences: Object.fromEntries([...this.sequences.entries()].sort((a, b) => Number(a[0]) - Number(b[0]))), consumedKeys: [...this.consumedKeys].slice(-300), records: [...this.rows.values()].map((r) => this._diskRow(r)) }, null, 1), 'utf8')
      fs.renameSync(tmp, this.file)
    } catch (e) { this.log(`save failed: ${String(e?.message || e).slice(0, 180)}`) }
  }

  _nextRequest(code) {
    const c = String(Number(code)); const seq = (this.sequences.get(c) || 0) + 1
    if (seq > MAX_F) throw new Error(`对话 ${c} 的请求号已达上限`)
    this.sequences.set(c, seq); return { seq, token: formatRequestToken(c, seq), header: formatRequestHeader(c), key: `F${seq}` }
  }

  _mirrorDelayMs() {
    let ms = this._mirrorDelayOverride !== undefined ? Number(this._mirrorDelayOverride) : Number(this.config.approvalDesktopMirrorDelayMs ?? DEFAULT_MIRROR_DELAY_MS)
    try {
      const s = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8').replace(/^\uFEFF/, ''))
      if (s && s.desktopMirrorDelayMs !== undefined) ms = Number(s.desktopMirrorDelayMs)
    } catch { /* use config/default */ }
    if (!Number.isFinite(ms)) return DEFAULT_MIRROR_DELAY_MS
    return Math.max(10, Math.min(24 * 3600 * 1000, ms))
  }

  _originFor(sessionId) {
    if (this._originForOverride) return this._originForOverride(sessionId)
    try { return this.bridge.approvalOriginFor?.(sessionId) === 'wechat-a' ? 'wechat-a' : 'desktop-only' } catch { return 'desktop-only' }
  }

  // ----------------------------------------------------------------- lifecycle
  start() {
    if (this.started || this.disposed) return
    this.started = true
    if (this.config.approvalEnabled === false) { this.log('disabled by config; native desktop answerer remains'); return }
    try {
      const off = this.bridge.ctx.on('approval/request', (req, next) => this.handleRequest(req, next), { prepend: true })
      this.offAnswerer = typeof off === 'function' ? off : null
      this.log(`answerer registered prepend=true; A waits indefinitely; B/desktop native-first + WeChat mirror delay=${this._mirrorDelayMs()}ms`)
    } catch (e) { this.log(`register answerer failed: ${String(e?.stack || e).slice(0, 400)}`) }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    try { this.offAnswerer?.() } catch { /* ignore */ }
    this.offAnswerer = null
    for (const row of [...this.activeByToken.values()]) {
      if (row.state !== 'waiting') continue
      this._removeActive(row); this._cancelPendingNotice(row); row.state = 'unavailable'; row.finalOutcome = 'unavailable'
      try { row._resolve?.({ kind: 'answer', outcome: 'unavailable' }) } catch { /* ignore */ }
    }
    for (const entry of [...this.nativePending.values()]) this._finishNativeFailClosed(entry)
    this._save(); this.log('disposed; unresolved local waits failed closed')
  }

  enabledSession(sessionId) {
    return Object.values(this.bridge.registryDoc?.dialogs || {}).find((r) => r.sessionId === sessionId && r.status === 'active') || null
  }

  // ------------------------------------------------------------- audit events
  onSessionEvent(session, event) {
    if (!session?.id || !event || typeof event.type !== 'string') return
    if (event.type === 'approval/asked') {
      if (!this.enabledSession(session.id)) return
      const d = event.data || {}; const arr = this.askedBySession.get(session.id) || []
      arr.push({ id: String(d.id || ''), toolName: d.toolName, callId: d.callId, reason: d.reason, at: event.time || Date.now() })
      if (arr.length > 12) arr.splice(0, arr.length - 12); this.askedBySession.set(session.id, arr)
    } else if (event.type === 'approval/decided') {
      const id = String(event.data?.id || '')
      for (const [sid, arr] of this.askedBySession) { const left = arr.filter((x) => x.id !== id); if (left.length) this.askedBySession.set(sid, left); else this.askedBySession.delete(sid) }
      this.onDecided(id, String(event.data?.outcome || 'unavailable'))
    }
  }

  _takeAsked(sessionId, req) {
    const arr = this.askedBySession.get(sessionId) || []
    let idx = arr.findIndex((a) => a.toolName === req.toolName && req.callId !== undefined && a.callId === req.callId)
    if (idx < 0) idx = arr.findIndex((a) => a.toolName === req.toolName && req.callId === undefined)
    if (idx < 0) idx = arr.findIndex((a) => a.toolName === req.toolName)
    return idx >= 0 ? arr.splice(idx, 1)[0] : null
  }

  // --------------------------------------------------------------- request path
  async handleRequest(req, next) {
    const fallback = typeof next === 'function' ? next : async () => 'unavailable'
    if (this.disposed || !req?.agent?.session?.id) return await fallback()
    const sessionId = req.agent.session.id; const rec = this.enabledSession(sessionId)
    if (!rec) return await fallback()
    if (req.signal?.aborted) return 'cancelled'
    const asked = this._takeAsked(sessionId, req)
    if (!asked?.id) { this.log(`no matching approval/asked audit for ${sessionId}/${sanitizeToolName(req.toolName)}; delegate native`); return await fallback() }
    const origin = this._originFor(sessionId)
    this.log(`REQUEST ${sessionId} dialog=${rec.code} tool=${sanitizeToolName(req.toolName)} origin=${origin} audit=${asked.id}`)
    if (origin === 'wechat-a') return await this._handleWechatDirect(req, fallback, sessionId, rec, asked)
    return await this._handleDesktopNative(req, fallback, sessionId, rec, asked)
  }

  _newRow({ assigned, origin, requestId, sessionId, code, req, resolveOutbox }) {
    const now = new Date().toISOString()
    return {
      token: assigned.token, header: assigned.header, key: assigned.key, seq: assigned.seq, origin, requestId, sessionId, code: String(code),
      toolName: sanitizeToolName(req.toolName), reasonSummary: summarizeApprovalReason(req.reason), state: 'waiting', noticeOutId: null, noticeState: 'queued',
      createdAt: now, _resolve: resolveOutbox || null,
    }
  }

  _publishRow(row) {
    this.rows.set(row.token, row); this.activeByToken.set(row.token, row); this._save()
    this.log(`${row.origin === 'wechat-a' ? 'WAITING-A' : 'MIRRORING-WECHAT'} ${row.token} dialog=${row.code} tool=${row.toolName} request=${row.requestId} noticeFailover=${this.noticeFailoverMs}ms`)
    row.noticeOutId = this.bridge.enqueueApprovalNotice(approvalNoticeText(row), row.code, 'approval-request', row.token)
    this._save(); this._armNoticeFailover(row); void this._watchNotice(row)
  }

  async _handleWechatDirect(req, fallback, sessionId, rec, asked) {
    let assigned; try { assigned = this._nextRequest(rec.code) } catch (e) { this.log(`cannot allocate: ${e.message}`); return await fallback() }
    const wait = deferred()
    const row = this._newRow({ assigned, origin: 'wechat-a', requestId: asked.id, sessionId, code: rec.code, req, resolveOutbox: (d) => wait.resolve(d) })
    row._offAbort = this._bindAbort(req.signal, () => { if (row.state === 'waiting') { this.log(`CANCELLED ${row.token} by abort signal`); this._settleAnswer(row, 'cancelled', 'abort-signal') } })
    this._publishRow(row)
    try {
      const decision = await wait.promise
      if (decision.kind === 'delegate') return await fallback()
      return decision.outcome || 'unavailable'
    } catch (e) {
      this.log(`A request path error ${row.token}: ${String(e?.message || e).slice(0, 240)}`)
      if (row.state === 'waiting') { this._removeActive(row); this._cancelPendingNotice(row); row.state = 'failed'; row.outcome = 'unavailable' }
      return 'unavailable'
    } finally { try { row._offAbort?.() } catch { /* ignore */ } }
  }

  _bindAbort(signal, fn) {
    if (!signal || typeof signal.addEventListener !== 'function') return null
    if (signal.aborted) { fn(); return null }
    signal.addEventListener('abort', fn, { once: true })
    return () => signal.removeEventListener('abort', fn)
  }

  /**
   * B/桌面：调用下一位（原生桌面UI）并拿住它的 Promise；用代理 signal 让 UI 注册一份可撤销等待。
   * 延迟到点前原生正常；到点后只额外发微信，不取消 UI。谁先返回有效结果谁生效；微信先赢时中止代理 signal 撤掉桌面旧卡。
   */
  async _handleDesktopNative(req, fallback, sessionId, rec, asked) {
    const controller = new AbortController()
    const originalSignal = req.signal
    let swapped = false
    try { req.signal = controller.signal; swapped = req.signal === controller.signal } catch { swapped = false }
    let nativePromise
    try { nativePromise = Promise.resolve(fallback()) } catch (e) { nativePromise = Promise.reject(e) }
    // 不要在 fallback() 返回后立刻恢复 req.signal。DSH 网关会稍后在异步消费队列时
    // 从同一个 request 上投影 signal，再订阅它的 abort 给桌面发 cancel 帧；
    // 过早恢复会让桌面 PendingApproval 永远收不到取消，留下幽灵卡片。
    // 保留代理 signal 直到原生结果返回或本应答者 finally 结束。
    if (!swapped) { try { req.signal = originalSignal } catch { /* ignore */ } }
    const outer = deferred()
    const entry = { requestId: asked.id, sessionId, code: String(rec.code), req, asked, controller, swapped, originalSignal, nativeSettled: false, state: 'native', row: null, timer: null, outer, offOriginalAbort: null }
    this.nativePending.set(asked.id, entry)
    entry.nativePromise = nativePromise.then((outcome) => ({ ok: true, outcome }), (error) => ({ ok: false, error }))
    void entry.nativePromise.then((result) => this._nativeDone(entry, result))
    if (originalSignal) {
      const onAbort = () => { try { controller.abort(originalSignal.reason || new Error('original approval aborted')) } catch { /* ignore */ } this._nativeAbort(entry) }
      if (originalSignal.aborted) return 'cancelled'
      originalSignal.addEventListener('abort', onAbort, { once: true }); entry.offOriginalAbort = () => originalSignal.removeEventListener('abort', onAbort)
    }
    const delay = this._mirrorDelayMs()
    if (swapped && delay > 0) {
      entry.timer = setTimeout(() => { entry.timer = null; this._promoteNative(entry) }, delay); entry.timer.unref?.()
    } else if (!swapped) this.log(`native relay for ${asked.id} cannot be cancelled safely (request signal immutable); WeChat mirror disabled, desktop only`)
    this.log(`NATIVE-FIRST ${asked.id} dialog=${rec.code} tool=${sanitizeToolName(req.toolName)} proxySignal=${swapped} mirrorAfter=${swapped ? delay : 'disabled'}ms`)
    try { return await outer.promise } catch { return 'unavailable' } finally {
      try { if (swapped) req.signal = originalSignal } catch { /* ignore */ }
      if (entry.timer) { clearTimeout(entry.timer); entry.timer = null }
      try { entry.offOriginalAbort?.() } catch { /* ignore */ }
      this.nativePending.delete(asked.id)
    }
  }

  _promoteNative(entry) {
    if (this.disposed || entry.state !== 'native' || entry.nativeSettled) return
    const rec = this.enabledSession(entry.sessionId) || { code: entry.code }
    let assigned; try { assigned = this._nextRequest(rec.code) } catch (e) { this.log(`cannot allocate mirror entry: ${e.message}`); return }
    const row = this._newRow({ assigned, origin: 'desktop-relay', requestId: entry.requestId, sessionId: entry.sessionId, code: rec.code, req: entry.req, resolveOutbox: (d) => { if (d.kind === 'answer') entry.outer.resolve(d.outcome) } })
    row.nativeEntry = entry; entry.row = row; entry.state = 'promoted'; this._publishRow(row)
    this.log(`MIRRORED-TO-WECHAT ${row.token} for native request ${entry.requestId}; desktop card stays active, first valid answer wins`)
  }

  _nativeAbort(entry) {
    if (entry.state === 'native') {
      entry.state = 'cancelled'; entry.nativeSettled = true
      if (entry.timer) { clearTimeout(entry.timer); entry.timer = null }
      entry.outer.resolve('cancelled')
    } else if (entry.state === 'promoted' && entry.row) this._settleAnswer(entry.row, 'cancelled', 'abort-signal')
  }

  _nativeDone(entry, result) {
    if (entry.state === 'wechat-settled' || entry.state === 'cancelled' || entry.state === 'disposed') { this.nativePending.delete(entry.requestId); return }
    if (!result.ok) {
      // 原生 UI 拒绝 Promise（含我们主动撤销代理 signal）。没有给出正式 outcome 就失败关闭，不能猜成拒绝或允许。
      this.log(`native UI ended without outcome for ${entry.requestId}: ${String(result.error?.message || result.error).slice(0, 180)}`)
      if (entry.state === 'promoted' && entry.row?.state === 'waiting') this._settleAnswer(entry.row, 'unavailable', 'native-ui-unavailable')
      else if (entry.state === 'promoted') { entry.nativeSettled = true; entry.state = 'native-unavailable'; entry.outer.resolve('unavailable') }
      else if (entry.state === 'native') { entry.nativeSettled = true; entry.state = 'native-unavailable'; entry.outer.resolve('unavailable') }
      this.nativePending.delete(entry.requestId); return
    }
    entry.nativeSettled = true
    if (entry.state === 'native') { entry.state = 'native-settled'; entry.outer.resolve(result.outcome || 'unavailable') }
    else if (entry.state === 'promoted' && entry.row?.state === 'waiting') {
      entry.state = 'native-settled'; entry.row.nativeOutcome = result.outcome || 'unavailable'
      this._settleAnswer(entry.row, result.outcome || 'unavailable', 'desktop-native')
    } else if (entry.state === 'promoted') {
      // 微信镜像通知没发出/被撤销，原生桌面仍独立工作；以原生结果返回。
      entry.state = 'native-settled'; entry.outer.resolve(result.outcome || 'unavailable')
    }
    this.nativePending.delete(entry.requestId)
  }

  _finishNativeFailClosed(entry) {
    if (entry.state === 'native' || entry.state === 'promoted') {
      const wasNative = entry.state === 'native'
      entry.state = 'disposed'; entry.nativeSettled = true
      if (entry.timer) { clearTimeout(entry.timer); entry.timer = null }
      try { entry.controller.abort(new Error('bridge disposed')) } catch { /* ignore */ }
      if (wasNative) entry.outer.resolve('unavailable')
    }
  }

  _armNoticeFailover(row) {
    if (row._noticeTimer) clearTimeout(row._noticeTimer)
    row._noticeTimer = setTimeout(() => {
      row._noticeTimer = null
      if (row.state !== 'waiting' || row.noticeState === 'sent') return
      this._noticeUnavailable(row, 'notice-not-confirmed')
    }, this.noticeFailoverMs)
    row._noticeTimer.unref?.()
  }

  _noticeUnavailable(row, reason) {
    if (row._noticeTimer) { clearTimeout(row._noticeTimer); row._noticeTimer = null }
    if (row.origin === 'wechat-a') { this._delegate(row, reason); return }
    this.log(`MIRROR notice unavailable ${row.token} reason=${reason}; native desktop remains active`)
    if (row.state === 'waiting') { this._removeActive(row); row.state = 'notice-failed'; row.delegateReason = reason; this._save() }
  }

  async _watchNotice(row) {
    const sleep = () => new Promise((r) => setTimeout(r, this.noticePollMs).unref?.())
    while (!this.disposed && row.state === 'waiting' && row.noticeState !== 'sent') {
      const entry = (this.bridge.state?.outbox || []).find((e) => e.id === row.noticeOutId)
      if (!entry) { this._noticeUnavailable(row, 'notice-missing'); return }
      if (entry.state === 'failed') { this.log(`notice failed ${row.token}: ${String(entry.error || '').slice(0, 220)}`); this._noticeUnavailable(row, 'notice-failed'); return }
      if (entry.state === 'sent') {
        row.noticeState = 'sent'; row.noticeEchoSeq = Number(entry.echo?.seq || 0)
        if (row._noticeTimer) { clearTimeout(row._noticeTimer); row._noticeTimer = null }
        this._save(); this.log(`NOTICE SENT ${row.token} echoSeq=${row.noticeEchoSeq || '?'}`)
        if (!(row.noticeEchoSeq > 0)) this._noticeUnavailable(row, 'notice-echo-unverifiable')
        return
      }
      await sleep()
    }
  }

  _removeActive(row) {
    if (this.activeByToken.get(row.token) === row) this.activeByToken.delete(row.token)
  }

  _cancelPendingNotice(row) { try { this.bridge.cancelPendingApprovalNotice?.(row.noticeOutId) } catch { /* ignore */ } }

  _settleAnswer(row, outcome, via, msgKey = null) {
    if (row.state !== 'waiting') return false
    if (row._noticeTimer) { clearTimeout(row._noticeTimer); row._noticeTimer = null }
    this._removeActive(row); row.state = 'answered'; row.outcome = outcome; row.answeredAt = new Date().toISOString(); row.answeredVia = via
    if (msgKey) { row.answeredMessageKey = msgKey; this._rememberConsumed(msgKey) }
    if (row.noticeState !== 'sent') this._cancelPendingNotice(row)
    if (via === 'wechat-command' && row.nativeEntry) {
      const entry = row.nativeEntry
      if (!entry.nativeSettled && entry.state === 'promoted') { entry.state = 'wechat-settled'; entry.controller.abort(new Error('answered via WeChat')) }
    }
    this._save(); this.log(`ANSWER ${row.token} dialog=${row.code} outcome=${outcome} via=${via}`)
    try { row._resolve?.({ kind: 'answer', outcome }) } catch { /* ignore */ }
    return true
  }

  _delegate(row, reason) {
    if (row.state !== 'waiting') return false
    if (row._noticeTimer) { clearTimeout(row._noticeTimer); row._noticeTimer = null }
    this._removeActive(row); this._cancelPendingNotice(row); row.state = 'delegated'; row.delegatedAt = new Date().toISOString(); row.delegateReason = reason
    this._save(); this.log(`DELEGATED ${row.token} reason=${reason} → native desktop UI`)
    try { row._resolve?.({ kind: 'delegate', reason }) } catch { /* ignore */ }
    return true
  }

  // ------------------------------------------------------------ actual outcome
  onDecided(requestId, outcome) {
    if (!requestId) return
    let row = null; for (const r of this.rows.values()) if (r.requestId === requestId) { row = r; break }
    if (!row) return
    row.decidedAt = new Date().toISOString(); row.finalOutcome = outcome
    if (row.state === 'waiting') {
      // 原生桌面绕过应答者直接决定、或外部已结算：释放等待并撤销编号。
      this._removeActive(row); if (row._noticeTimer) { clearTimeout(row._noticeTimer); row._noticeTimer = null }
      row.state = 'external-decided'; try { row._resolve?.({ kind: 'answer', outcome }) } catch { /* ignore */ }
    }
    this._save(); this.log(`DECIDED ${row.token} outcome=${outcome} via=${row.answeredVia || row.state || 'external'}`)
    if (row.noticeState !== 'sent') return
    const zh = OUTCOME_ZH[outcome] || '结果未知（未批准）'; let body
    if (row.state === 'notice-failed') return
    else if (row.answeredVia === 'desktop-native' || row.state === 'delegated' || row.state === 'external-decided') body = `${row.code}号对话已由桌面处理：${zh}。这个微信请求已失效。`
    else if (row.answeredVia === 'wechat-command') body = `${row.code}号对话：${zh}。`
    else if (row.finalOutcome === 'cancelled') body = `${row.code}号对话的请求已取消，未执行。`
    else body = `${row.code}号对话：${zh}。`
    this.bridge.enqueueApprovalNotice(`${row.header}\n${row.key}:审批结果｜${body}`, row.code, 'approval-result', row.token)
  }

  // ---------------------------------------------------------------- WeChat in
  _isFreshReply(row, msg) {
    return row.noticeState === 'sent' && Number(row.noticeEchoSeq || 0) > 0 && Number(msg?.seq || 0) > Number(row.noticeEchoSeq || 0)
  }

  _rememberConsumed(key) { if (!key) return; this.consumedKeys.add(key); while (this.consumedKeys.size > 300) this.consumedKeys.delete(this.consumedKeys.values().next().value) }

  _hint(kind, row, code = row?.code || '110') {
    const ref = typeof row === 'string' ? parseToken(row) : { header: row?.header || 'E110', key: row?.key || 'F1' }
    const id = this.bridge.enqueueApprovalNotice(approvalHintText(kind, ref), code || '?', 'approval-hint', row?.token || null)
    return id
  }

  handleInbound(msg) {
    if (this.disposed || !approvalSenderIsOwner(msg, this.config)) return { handled: false }
    const raw = String(msg.text ?? '')
    if (msg.key && this.consumedKeys.has(msg.key)) return { handled: true, action: 'none', token: null, outcome: null, reply: null }
    const pending = this.activeByToken.size > 0
    const parsed = parseApprovalReply(raw)
    if (parsed.status === 'none') {
      if (classifyApprovalAction(raw) && pending) {
        const row = [...this.activeByToken.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0]
        return { handled: true, action: 'hint', outcome: null, reply: this._hint('missingHeader', row) }
      }
      return { handled: false }
    }
    if (parsed.status === 'invalid-envelope') {
      if (!pending) return { handled: true, action: 'none', outcome: null, reply: null }
      const row = [...this.activeByToken.values()][0]; return { handled: true, action: 'hint', outcome: null, reply: this._hint('format', row) }
    }
    if (parsed.status === 'invalid' || parsed.status === 'empty') {
      const row = [...this.activeByToken.values()].find((r) => r.code === parsed.code) || [...this.activeByToken.values()][0]
      const ref = row || parseToken(`${parsed.header}F1`)
      return { handled: true, action: 'hint', error: 'invalid-envelope', outcome: null, reply: this._hint('invalid', ref, parsed.code) }
    }
    // 批次内每个 F 独立核对。语法已整条验证；这里没有跨条目的“后一个覆盖前一个”。
    const results = []; let hintReply = null; let anyCustom = false
    for (const item of parsed.items) {
      const row = this.activeByToken.get(item.token)
      if (!row) { results.push({ key: item.key, token: item.token, status: 'ended', outcome: null }); if (!hintReply) hintReply = this._hint('ended', item.token, parsed.code); continue }
      if (!this._isFreshReply(row, msg)) {
        this.log(`STALE/UNVERIFIED reply ignored ${row.token} key=${msg.key || '-'} msgSeq=${Number(msg.seq || 0)} noticeSeq=${Number(row.noticeEchoSeq || 0)}`)
        results.push({ key: item.key, token: item.token, status: 'stale', outcome: null }); if (!hintReply) hintReply = this._hint('stale', row); continue
      }
      if (item.outcome) {
        const ok = this._settleAnswer(row, item.outcome, 'wechat-command', msg.key)
        results.push({ key: item.key, token: item.token, status: ok ? 'answered' : 'already-handled', outcome: ok ? item.outcome : null })
      } else {
        row.customJudgment = Array.from(item.body).slice(0, 2000).join(''); row.customAt = new Date().toISOString(); row.customMessageKey = msg.key || null
        this._rememberConsumed(msg.key); anyCustom = true; results.push({ key: item.key, token: item.token, status: 'judgment-recorded', outcome: null })
        if (!hintReply) hintReply = this._hint('custom', row)
      }
    }
    if (anyCustom) this._save()
    const first = results[0] || {}
    return { handled: true, action: results.some((r) => r.status === 'answered') ? 'batch' : (anyCustom ? 'judgment-recorded' : 'batch-feedback'), token: first.token || null, outcome: first.outcome || null, results, reply: hintReply }
  }

  status() {
    return {
      enabled: this.started && !this.disposed && !!this.offAnswerer,
      mirrorDelayMs: this._mirrorDelayMs(), noticeFailoverMs: this.noticeFailoverMs,
      nativePending: [...this.nativePending.values()].map((e) => ({ requestId: e.requestId, code: e.code, state: e.state, proxySignal: e.swapped, token: e.row?.token || null })),
      sequences: Object.fromEntries(this.sequences),
      pending: [...this.activeByToken.values()].map((r) => ({ token: r.token, code: r.code, seq: r.seq, origin: r.origin, toolName: r.toolName, noticeState: r.noticeState, hasJudgment: !!r.customJudgment })),
      recent: [...this.rows.values()].slice(-8).map((r) => ({ token: r.token, code: r.code, state: r.state, origin: r.origin, outcome: r.finalOutcome || r.outcome || null })),
    }
  }
}
