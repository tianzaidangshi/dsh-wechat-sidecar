/**
 * source-policy.js — 回复来源归属规则（纯逻辑，无 Cordis / 文件 / 网络依赖，可单测与回放）。
 *
 * 目标（用户 2026-12-16 确认的规则）：
 *   - 来源是 DSH 界面的人类消息 → 最终答复只在界面，绝不发微信。
 *   - 来源是微信「{{INBOUND_GROUP_NAME}}」的请求 → 最终答复发回微信；微信任务由子智能体/后台任务隔轮完成后，
 *     其结果通知仍归属该微信任务，要回微信。
 *   - 归属不可靠/混合 → 默认不发，并在 turn/end 日志里记录原因（channel=unknown|mixed + why）。
 *
 * 输入是 DSH 0.3.0-rc.2 的 session 事件流（session/event 的 event 对象），按 seq 顺序喂给
 * `ingest(event)`；`attributeTurn(turn)` 返回该轮的归属结论。仅依据事件里的持久事实：
 *   - user/message：桥注入的微信消息有我们自己的 msgId（wx-...，台账 state.msgIndex/wechatMsgIds）；
 *     其余 source.kind==='user' 的消息一律视为界面/非微信人类输入（rpcId 用于日志区分）。
 *   - 子智能体：`subagent/catalog` 记录 childId/name（DSH 保证本地子级创建时写入父会话）；
 *     `subagent-settled` / `agent-message` 的 source.senderSessionId 用它映射到「子级创建轮」。
 *     父代理在某一轮里用 `send_message` 给某个子级派活（tool/call arguments.agent=名字）时，
 *     该子级的归属轮更新为这一轮（支持「复用长期子智能体」执行新渠道任务）。
 *   - 后台任务通知 tool-jobs：正文以 `background job <jobId>` 开头；用 `job/registered` 的 jobId
 *     映射到注册该 job 的轮。
 *   - goal 轮次唤醒：source.goalId → goal/change(operation=create) 所在轮。
 *   - retry（继续请求）→ 按界面/非微信人类沿续处理（不发微信）。
 *   - 其它来源（schedule/webhook/cordis-host-runner/未知 kind 或 form）→ unknown（默认不发）。
 *
 * 归属决策（对一个 turn 内被准入的全部 user/message）：
 *   1. 含作废的微信 msgId（state 里 seenInbound.state=voided）→ unknown（不发）。
 *   2. 同轮既有微信直发又有界面人类消息 → mixed（不发）。
 *   3. 归一化每个信号：微信直发=wechat；界面/非微信 user=ui；支持信号解析到其 origin 轮的
 *      channel（wechat/ui/unknown）。
 *   4. 有直发人类消息时：所有支持信号都必须与直发 channel 一致，否则 unknown（冲突 → 不发）。
 *   5. 没有直发人类消息时：至少有一个支持信号，且全部解析为同一已知渠道（wechat 或 ui）才成立；
 *      有 unknown 或 wechat/ui 混合 → 不发。
 *   6. 子级 origin 解析递归进行（子级在别轮被派活）；同轮自引用（本轮创建/派活的子级在本轮就
 *      发来通知）在存在直发 channel 时继承该 channel，否则视为 unknown；真正的循环 → unknown。
 */

export const CHANNEL = Object.freeze({
  WECHAT: 'wechat',
  UI: 'ui',
  UNKNOWN: 'unknown',
  MIXED: 'mixed',
})

/** 纯环境上下文/工具说明/状态快照类来源：不是一条「请求」，不参与归属判断。 */
const AMBIENT_KINDS = new Set([
  'agent-instructions',
  'runtime-context',
  'time-context',
  'skill-catalog',
  'skill-invocation',
  'ptc-mode',
  'model-selection',
  'user-approval',
  'plan-mode',
  'todo-reminder',
  'repeat-tool-reminder',
  'session-reference',
  'plugin-reference',
  'tool-registry',
  'timeline-priority',
  'latest-reminder',
  'tmux-context',
  'action-cards',
  'dsh-session-title-llm',
  'hooks-claude-code',
  'hooks-codex',
  'tool-goal',
  'cua-activity',
  'cua-held-inputs',
  'cua-inputs-released',
  'compact-checkpoint',
])

/** 这些 form 是上下文注入（catalog/instructions/snapshot/recall），不是唤醒/通知。 */
const AMBIENT_FORMS = new Set(['catalog', 'instructions', 'snapshot', 'recall'])

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const b of content) {
    if (b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string') {
      if (out) out += '\n'
      out += b.text
    }
  }
  return out
}

/** 从 tool-jobs 完成通知正文里取 jobId：正文以 `background job <jobId> …` 开头。 */
export function parseJobIdFromText(text) {
  const m = /(?:^|\n)\s*background job\s+([A-Za-z0-9_.:-]+)/i.exec(String(text || ''))
  return m ? m[1] : null
}

function parseToolArguments(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return null
  try {
    const v = JSON.parse(raw)
    return v && typeof v === 'object' ? v : null
  } catch {
    return null
  }
}

export class SourceAttributor {
  /**
   * @param {object} [opts]
   * @param {Set<string>|string[]} [opts.wechatMsgIds] 桥注入微信消息的 msgId（会在运行时新增）
   * @param {Set<string>|string[]} [opts.voidedMsgIds] 已标作废的微信 msgId（永不触发微信回复）
   */
  constructor(opts = {}) {
    this.wechatMsgIds = opts.wechatMsgIds instanceof Set ? opts.wechatMsgIds : new Set(opts.wechatMsgIds || [])
    this.voidedMsgIds = opts.voidedMsgIds instanceof Set ? opts.voidedMsgIds : new Set(opts.voidedMsgIds || [])
    this.turns = new Map() // turn -> { turn, startSeq, endSeq, endReason, inputs:[{seq,id,source,text}] }
    this.children = new Map() // childId -> { childId, name, label, spawnTurn, originTurn, assignedSeq }
    this.childByName = new Map() // name -> childId
    this.jobs = new Map() // jobId -> turn（job/registered 所在轮）
    this.goals = new Map() // goalId -> turn（goal/change create 所在轮）
    this.channelMemo = new Map() // turn -> attribution result
    this.resolving = new Set()
    this.currentTurn = null
    this.lastSeq = null
  }

  /** 运行时新增一条微信注入消息的 msgId。 */
  rememberWechat(msgId) {
    if (msgId) this.wechatMsgIds.add(String(msgId))
  }

  turnRecord(turn) {
    let rec = this.turns.get(turn)
    if (!rec) {
      rec = { turn, startSeq: null, endSeq: null, endReason: null, inputs: [] }
      this.turns.set(turn, rec)
    }
    return rec
  }

  /** 按 seq 顺序喂入 session 事件；重复/回退的 seq 会被忽略。 */
  ingest(event) {
    if (!event || typeof event !== 'object') return
    const type = event.type
    const data = event.data && typeof event.data === 'object' ? event.data : {}
    const seq = typeof event.seq === 'number' ? event.seq : null
    if (seq !== null) {
      if (this.lastSeq !== null && seq <= this.lastSeq) return
      this.lastSeq = seq
    }
    switch (type) {
      case 'turn/start': {
        if (data.turn === undefined || data.turn === null) break
        this.currentTurn = data.turn
        const rec = this.turnRecord(data.turn)
        if (rec.startSeq === null) rec.startSeq = seq
        break
      }
      case 'turn/end': {
        if (data.turn === undefined || data.turn === null) break
        const rec = this.turnRecord(data.turn)
        rec.endSeq = seq
        const r = data.reason
        rec.endReason = typeof r === 'string' ? r : (r && typeof r === 'object' ? r.kind : null)
        if (this.currentTurn === data.turn) this.currentTurn = null
        break
      }
      case 'user/message': {
        if (this.currentTurn === null) break
        const source = data.source && typeof data.source === 'object' ? data.source : {}
        this.turnRecord(this.currentTurn).inputs.push({
          seq,
          id: data.id,
          source,
          text: textOfContent(data.content),
        })
        break
      }
      case 'subagent/catalog': {
        const childId = data.childId
        if (!childId) break
        let child = this.children.get(childId)
        if (!child) {
          child = { childId, name: null, label: null, spawnTurn: this.currentTurn, originTurn: this.currentTurn, assignedSeq: null, createdSeq: seq }
          this.children.set(childId, child)
        }
        if (typeof data.name === 'string' && data.name) {
          child.name = data.name
          this.childByName.set(data.name, childId)
        }
        if (typeof data.label === 'string' && data.label && !child.label) child.label = data.label
        break
      }
      case 'tool/call': {
        if (data.name !== 'send_message') break
        if (this.currentTurn === null) break
        const args = parseToolArguments(data.arguments)
        if (!args) break
        let targets = args.agent
        if (Array.isArray(targets)) targets = targets.map((x) => String(x))
        else if (typeof targets === 'string') targets = targets.split(',').map((s) => s.trim()).filter(Boolean)
        else targets = []
        for (const t of targets) {
          const child = this.findChild(t)
          if (!child) continue
          child.originTurn = this.currentTurn
          child.assignedSeq = seq
        }
        break
      }
      case 'job/registered': {
        if (data.jobId && this.currentTurn !== null) this.jobs.set(data.jobId, this.currentTurn)
        break
      }
      case 'goal/change': {
        const goalId = data.goal && data.goal.id
        if (data.operation === 'create' && goalId && this.currentTurn !== null && !this.goals.has(goalId)) {
          this.goals.set(goalId, this.currentTurn)
        }
        break
      }
      default:
        break
    }
  }

  findChild(nameOrId) {
    if (!nameOrId) return null
    const key = String(nameOrId)
    if (this.children.has(key)) return this.children.get(key)
    const byName = this.childByName.get(key)
    if (byName) return this.children.get(byName) || null
    // 允许 "a/b" 形式：取最后一段按 name 匹配；匹配不到就放弃（默认不发）
    if (key.includes('/')) {
      const tail = key.slice(key.lastIndexOf('/') + 1)
      const id2 = this.childByName.get(tail)
      if (id2) return this.children.get(id2) || null
    }
    return null
  }

  _classify(inp) {
    const src = inp.source || {}
    const kind = typeof src.kind === 'string' ? src.kind : ''
    const form = typeof src.form === 'string' ? src.form : undefined
    const id = inp.id
    if (kind === 'user') {
      if (id && this.voidedMsgIds.has(id)) return { type: 'voided', label: 'voided-wechat-input' }
      if (id && this.wechatMsgIds.has(id)) return { type: 'direct', channel: CHANNEL.WECHAT, label: 'wechat-direct' }
      return {
        type: 'direct',
        channel: CHANNEL.UI,
        label: src.rpcId ? 'ui-user' : 'non-wechat-user',
      }
    }
    if (kind === 'subagent-settled') {
      return { type: 'support', resolver: 'child', ref: src.senderSessionId, label: 'subagent-settled' }
    }
    if (kind === 'agent-message') {
      return { type: 'support', resolver: 'child', ref: src.senderSessionId, label: 'agent-message' }
    }
    if (kind === 'team-message') {
      return { type: 'support', resolver: 'child', ref: src.senderId || src.senderSessionId, label: 'team-message' }
    }
    if (kind === 'tool-jobs') {
      if (form === 'notice' || form === undefined) {
        const jobId = parseJobIdFromText(inp.text)
        if (jobId) return { type: 'support', resolver: 'job', ref: jobId, label: 'tool-jobs' }
        return { type: 'support', resolver: 'unknown', label: 'tool-jobs(no-job-id)' }
      }
      return { type: 'ignored', label: 'tool-jobs:context' }
    }
    if (kind === 'goal') {
      return { type: 'support', resolver: 'goal', ref: src.goalId, label: 'goal' }
    }
    if (kind === 'retry') {
      // 界面/API 的继续请求：不是微信来源，按非微信人类延续处理（绝不发微信）。
      return { type: 'support', resolver: 'retry', label: 'retry' }
    }
    if (AMBIENT_KINDS.has(kind)) return { type: 'ignored', label: kind || '?' }
    if (form && AMBIENT_FORMS.has(form)) return { type: 'ignored', label: `${kind || '?'}:${form}` }
    return { type: 'support', resolver: 'unknown', label: `unhandled:${kind || '?'}${form ? ':' + form : ''}` }
  }

  /**
   * 归属某一轮。
   * @returns {{channel:'wechat'|'ui'|'unknown'|'mixed', reason:string, detail:string}}
   */
  attributeTurn(turn) {
    if (this.channelMemo.has(turn)) return this.channelMemo.get(turn)
    if (this.resolving.has(turn)) {
      return { channel: CHANNEL.UNKNOWN, reason: 'cycle', detail: `turn ${turn} attribution recursion` }
    }
    const rec = this.turns.get(turn)
    if (!rec) return { channel: CHANNEL.UNKNOWN, reason: 'no-turn-record', detail: '' }
    this.resolving.add(turn)
    let result
    try {
      result = this._computeTurn(rec)
    } finally {
      this.resolving.delete(turn)
    }
    this.channelMemo.set(turn, result)
    return result
  }

  _summarize(parts) {
    const s = parts.filter(Boolean).join('; ')
    return s.length > 600 ? s.slice(0, 600) + '…' : s
  }

  _computeTurn(rec) {
    const classified = rec.inputs.map((inp) => ({ inp, c: this._classify(inp) }))
    const voided = classified.filter((x) => x.c.type === 'voided')
    const direct = classified.filter((x) => x.c.type === 'direct')
    const supports = classified.filter((x) => x.c.type === 'support')
    const ignored = classified.filter((x) => x.c.type === 'ignored')

    if (voided.length) {
      return {
        channel: CHANNEL.UNKNOWN,
        reason: 'voided-wechat-input',
        detail: this._summarize([voided.map((v) => `${v.inp.id}`).join(',')].map((s) => `voided=${s}`).concat(ignored.length ? [`ignored=${ignored.length}`] : [])),
      }
    }
    const directChannels = new Set(direct.map((x) => x.c.channel))
    if (directChannels.size > 1) {
      return { channel: CHANNEL.MIXED, reason: 'mixed-direct-channels', detail: 'direct signals from both wechat and ui in one turn' }
    }
    const directChannel = directChannels.size === 1 ? [...directChannels][0] : null

    const resolved = supports.map((x) => Object.assign({ label: x.c.label, inp: x.inp }, this._resolveSupport(x.c, rec.turn, directChannel)))
    const parts = []
    for (const d of direct) parts.push(d.c.label)
    for (const r of resolved) parts.push(`${r.label}->${r.channel}(${r.detail || ''})`)
    if (ignored.length) parts.push(`ignored=${ignored.map((x) => x.c.label).join(',')}`)
    const detail = this._summarize(parts)

    if (directChannel) {
      const conflicts = resolved.filter((r) => r.channel !== directChannel)
      if (conflicts.length === 0) {
        return {
          channel: directChannel,
          reason: directChannel === CHANNEL.WECHAT ? 'wechat-direct' : 'ui-direct',
          detail,
        }
      }
      return {
        channel: CHANNEL.UNKNOWN,
        reason: directChannel === CHANNEL.WECHAT ? 'wechat-direct-conflicts-with-support' : 'ui-direct-conflicts-with-support',
        detail,
      }
    }
    if (resolved.length === 0) {
      return { channel: CHANNEL.UNKNOWN, reason: 'no-attributable-signal', detail }
    }
    const chans = new Set(resolved.map((r) => r.channel))
    if (chans.size > 1) {
      return { channel: CHANNEL.MIXED, reason: 'mixed-support', detail }
    }
    const ch = [...chans][0]
    if (ch === CHANNEL.UNKNOWN) {
      return { channel: CHANNEL.UNKNOWN, reason: 'unknown-support', detail }
    }
    return { channel: ch, reason: ch === CHANNEL.WECHAT ? 'wechat-support' : 'ui-support', detail }
  }

  _resolveOriginTurn(originTurn, currentTurn, directChannel, label) {
    if (originTurn === undefined || originTurn === null) {
      return { channel: CHANNEL.UNKNOWN, detail: `${label}: origin turn unknown` }
    }
    if (originTurn === currentTurn) {
      if (directChannel) {
        return { channel: directChannel, detail: `${label}: self-turn origin inherits direct ${directChannel}` }
      }
      return { channel: CHANNEL.UNKNOWN, detail: `${label}: self-turn origin but no direct human channel` }
    }
    const r = this.attributeTurn(originTurn)
    if (r.channel === CHANNEL.WECHAT || r.channel === CHANNEL.UI) {
      return { channel: r.channel, detail: `${label}: origin turn ${originTurn} (${r.reason})` }
    }
    return {
      channel: CHANNEL.UNKNOWN,
      detail: `${label}: origin turn ${originTurn} -> ${r.channel} (${r.reason})`,
    }
  }

  _resolveSupport(c, currentTurn, directChannel) {
    switch (c.resolver) {
      case 'child': {
        const child = this.children.get(c.ref)
        if (!child) return { channel: CHANNEL.UNKNOWN, detail: `child ${c.ref ? String(c.ref).slice(0, 12) : '(none)'} not in subagent/catalog` }
        const who = child.name || String(child.childId).slice(0, 12)
        return this._resolveOriginTurn(child.originTurn, currentTurn, directChannel, `child ${who}`)
      }
      case 'job': {
        const t = this.jobs.get(c.ref)
        if (t === undefined || t === null) return { channel: CHANNEL.UNKNOWN, detail: `job ${c.ref} not in job/registered` }
        return this._resolveOriginTurn(t, currentTurn, directChannel, `job ${c.ref}`)
      }
      case 'goal': {
        const t = this.goals.get(c.ref)
        if (t === undefined || t === null) return { channel: CHANNEL.UNKNOWN, detail: `goal ${c.ref || '(none)'} not in goal/change(create)` }
        return this._resolveOriginTurn(t, currentTurn, directChannel, `goal ${String(c.ref).slice(0, 16)}`)
      }
      case 'retry':
        return { channel: CHANNEL.UI, detail: 'retry continuation treated as non-wechat human continuation' }
      default:
        return { channel: CHANNEL.UNKNOWN, detail: `unhandled source (${c.label})` }
    }
  }
}
