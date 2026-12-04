/**
 * DSH 一侧的实现：投递（照官方原型 delivery.ts）与会话操作。
 * 只用 ctx 上的服务，不 import 任何 @deepseek-ai 包（link 安装解析不到，spike G1 坑 1）。
 */
import fs from 'node:fs'
import type { DeliveryPort, DeliverInput } from './delivery.ts'
import { SOURCE_KIND } from './delivery.ts'
import type { SessionPort, LiveStatus, AllowedRoute, ModelChoice } from './core.ts'
import type { PanelPort, ContentPart, TurnText } from './panel-service.ts'
import type { Role } from './store.ts'

/* eslint-disable @typescript-eslint/no-explicit-any */
type Ctx = any
type Agent = any

export const PRESET_IDS = { master: 'dsh-master-master', exec: 'dsh-master-exec' } as const

export interface PortOptions { sessionModel?: { provider: string; model: string } | undefined; permissionPreset: string }
/** 0.2.7：审批是独立于沙箱的第二个维度（ask / never）。never = 不弹窗，越界的写直接失败。 */
export type ApprovalPolicy = 'ask' | 'never'

/** 设置里那个命名空间（宿主插件的 id）：子智能体模型选择。 */
const SUBAGENT_MODEL_SELECTION_NS = 'subagent-model-selection-settings'

import { pendingFromRecord, type PendingInRecord } from './waiting.ts'
function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object') { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v) }
  return o
}

async function readEvents(ctx: Ctx, sessionId: string, each: (e: any) => void): Promise<void> {
  await ctx.sessionPersistence.flush()
  const handle = await ctx.sessionPersistence.open(sessionId, 'read')
  try {
    for (let offset = 0; ;) {
      const { events } = await handle.read(offset, 512)
      if (!events.length) break
      for (const e of events) each(e)
      offset += events.length
    }
  } finally {
    if (typeof handle[Symbol.asyncDispose] === 'function') await handle[Symbol.asyncDispose]()
    else await handle.close?.()
  }
}

export class DshPorts implements DeliveryPort, SessionPort, PanelPort {
  /** 每个 Agent 会话里已经有的 dsh-master 消息 ID（实时事件 + 持久历史）。 */
  private readonly seen = new WeakMap<object, { ids: Set<string>; loaded?: Promise<void> }>()
  constructor(private readonly ctx: Ctx, private readonly opts: PortOptions, private readonly faultFile?: string) {
    ctx.on('session/event', (session: any, event: any) => {
      if (event?.type !== 'user/message' || event.data?.source?.kind !== SOURCE_KIND) return
      this.seen.get(session)?.ids.add(event.data.id)
    })
  }

  private async history(agent: Agent): Promise<Set<string>> {
    let state = this.seen.get(agent.session)
    if (!state) { state = { ids: new Set() }; this.seen.set(agent.session, state) }
    const s = state
    s.loaded ??= readEvents(this.ctx, agent.id, e => {
      if (e.type === 'user/message' && e.data?.source?.kind === SOURCE_KIND) s.ids.add(e.data.id)
    }).catch(err => { s.loaded = undefined; throw err })
    await s.loaded
    return s.ids
  }

  private async resolve(id: string): Promise<Agent> {
    const r = await this.ctx.sessionController.resolveAgent(id)
    if ('error' in r) throw new Error(`resolveAgent(${id}): ${r.error?.code ?? JSON.stringify(r.error)}`)
    return r.agent
  }

  async deliver(input: DeliverInput): Promise<'delivered' | 'already'> {
    if (this.faultFile && fs.existsSync(this.faultFile)) throw new Error(`fault injection: ${this.faultFile} 存在`)
    const agent = await this.resolve(input.to)
    const ids = await this.history(agent)
    if (this.ctx.agents.get(input.to) !== agent) throw new Error('投递目标在等待期间被销毁')
    const pending = [...(agent.inbox?.nextTurn ?? []), ...(agent.inbox?.nextStep ?? [])].some((m: any) => m.id === input.messageId)
    if (ids.has(input.messageId) || pending) return 'already'
    const source = input.mode === 'inject' ? { kind: SOURCE_KIND, form: 'notice', summary: input.summary.slice(0, 120) } : { kind: SOURCE_KIND, form: 'relay' }
    const message = deepFreeze(structuredClone({ id: input.messageId, role: 'user', content: [{ type: 'text', text: input.text }], source }))
    if (input.mode === 'inject') { agent.inject(message); ids.add(input.messageId) }
    else if (input.mode === 'steer') agent.steer(message)
    else agent.followup(message)
    await this.ctx.sessionPersistence.flush()
    return 'delivered'
  }

  async ensureSession(input: { id: string; cwd: string; title: string; role: Role; preset?: string | undefined; model?: AllowedRoute | undefined; approval?: ApprovalPolicy | undefined }): Promise<void> {
    let r = await this.ctx.sessionController.resolveAgent(input.id)
    let created = false
    if ('error' in r) {
      if (r.error?.code !== 'session/not-found') throw new Error(`resolveAgent(${input.id}): ${r.error?.code}`)
      const ws = await this.ctx.workspaceRegistry.create(input.cwd)
      await this.ctx.sessionController.create({ sessionId: input.id, workspaceId: ws.id, agentPreset: PRESET_IDS[input.role] })
      r = await this.ctx.sessionController.resolveAgent(input.id)
      if ('error' in r) throw new Error(`创建后仍找不到会话 ${input.id}: ${r.error?.code}`)
      await this.ctx.sessionController.rename({ sessionId: input.id, title: input.title })
      created = true
    }
    // 权限（预设 + 审批）先落地，再选模型：0.2.1 上选模型会抛，
    // 顺序反了就会留下「成员既没模型、也没沙箱预设」的半成品（G19-2 必改 2）。
    this.applyPermission(r.agent, input.preset ?? this.opts.permissionPreset, input.approval)
    // 插件配置的 sessionModel（旧配置，所有新会话一个模型）：0.2.2 起走 agent.model.select，
    // 只改这个会话、不再把用户的全局默认模型一起换掉；0.2.1 没有 agent.model，只能照旧（README 已知问题）。
    if (created && this.opts.sessionModel && !input.model) {
      if (typeof r.agent.model?.select === 'function') { r.agent.model.select({ ...this.opts.sessionModel }); await this.ctx.sessionPersistence?.flush?.() }
      else await this.ctx.sessionController.selectModel({ sessionId: input.id, ...this.opts.sessionModel })
    }
    // 成员自己选的模型（总管派活时定的）优先于插件的全局 sessionModel。
    // 用 agent.model.select 而不是 sessionController.selectModel：后者还会把选择存成
    // 全局默认模型（agentDefaultModel.saveSelection），每派一个成员就会改掉用户的默认。
    if (input.model) {
      const agent = r.agent
      if (typeof agent.model?.select !== 'function') throw new Error('这个 DSH 版本不支持只给一个会话选模型（没有 agent.model）')
      agent.model.select({ provider: input.model.provider, model: input.model.model })
      await this.ctx.sessionPersistence?.flush?.()
    }
  }

  /** 宿主能不能只给一个会话选模型、不改全局默认（0.2.2 起有 agent.model）。 */
  async modelSupported(probeSessionId: string): Promise<boolean> {
    try {
      const r = await this.ctx.sessionController.resolveAgent(probeSessionId)
      return !('error' in r) && typeof r.agent?.model?.select === 'function'
    } catch { return false }
  }

  /**
   * 0.2.7：权限是两个维度——沙箱范围（预设）+ 审批行为（ask / never）。
   * 顺序有讲究：permissionPresets.set 会把沙箱和审批一起写回去，所以审批必须后设，否则被覆盖成预设里的 ask。
   */
  private applyPermission(agent: Agent, preset: string, approval?: ApprovalPolicy): void {
    this.ctx.permissionPresets?.set(agent.session, preset)
    if (approval && typeof this.ctx.approval?.setPolicy === 'function') this.ctx.approval.setPolicy(agent, approval)
  }

  /** 0.2.6：把已经存在的会话切到配置里的权限预设（成员被唤醒时落一次，改配置不用重建会话）。 */
  async applyPreset(id: string, preset: string, approval?: ApprovalPolicy): Promise<void> {
    const agent = await this.resolve(id)
    this.applyPermission(agent, preset, approval)
  }

  /**
   * 宿主授权的模型清单：设置 → 子智能体 → 模型选择里勾的那些。
   * 只给总管看这些，它给成员挑模型时不能挑清单外的。
   */
  async allowedModels(): Promise<ModelChoice[]> {
    const routes = this.authorizedRoutes()
    if (!routes.length) return []
    const names = new Map<string, { name?: string; description?: string }>()
    try {
      const catalog = await this.ctx.sessionController.modelCatalog()
      for (const group of catalog.groups ?? []) {
        for (const model of group.models ?? []) {
          names.set(`${group.id}/${model.id}`, { name: model.name, description: model.description })
        }
      }
    } catch { /* 目录拿不到就只给路由，不给名字 */ }
    return routes.map(route => ({ ...route, ...(names.get(`${route.provider}/${route.model}`) ?? {}) }))
  }

  /** 读设置命名空间里的授权路由（设置 → 子智能体 → 模型选择）。 */
  private authorizedRoutes(): AllowedRoute[] {
    try {
      const settings = this.ctx.get?.('settings')
      const rows = settings?.describe?.() ?? []
      const row = rows.find((r: any) => r?.ns === SUBAGENT_MODEL_SELECTION_NS)
      const value = row?.value as { enabled?: boolean; allowedModels?: AllowedRoute[] } | undefined
      if (!value?.enabled) return []
      const list = Array.isArray(value.allowedModels) ? value.allowedModels : []
      return list.filter((r): r is AllowedRoute => typeof r?.provider === 'string' && typeof r?.model === 'string' && r.provider !== '' && r.model !== '')
    } catch { return [] }
  }

  status(id: string): LiveStatus {
    const a = this.ctx.agents.get(id)
    if (!a) return 'cold'
    return a.status === 'running' ? 'running' : 'idle'
  }

  async promptUser(sessionId: string, requestId: string, content: ContentPart[]): Promise<void> {
    await this.ctx.sessionController.prompt({ requestId, sessionId, mode: 'queue', content }, AbortSignal.timeout(30_000))
  }

  /** 从会话记录里读出某一轮：用户原话 + 插件转来的消息 + 助手文字回复（只读，不另存副本）。 */
  /** G5-F ② 补扫用：读这个会话的记录，返回问了还没结果的审批 / 选择题。 */
  async pendingWaits(sessionId: string): Promise<PendingInRecord[]> {
    const evs: Array<{ type: string; time?: unknown; data?: any }> = []
    await readEvents(this.ctx, sessionId, e => { if (/^(approval\/|tool\/(call|result)$|turn\/end$)/.test(String(e?.type))) evs.push({ type: e.type, time: e.time, data: e.data }) })
    return pendingFromRecord(evs)
  }

  async turnText(sessionId: string, turn: number): Promise<TurnText | undefined> {
    let cur: TurnText | undefined; let done = false
    const textOf = (c: any[]) => (c ?? []).map((x: any) => x?.text ?? '').join('').trim()
    await readEvents(this.ctx, sessionId, e => {
      if (done) return
      if (e.type === 'turn/start') { if (cur) { done = true; return } if (Number(e.data?.turn) === turn) cur = { turn, seqStart: Number(e.seq), seqEnd: null, ended: false, parts: [] } ; return }
      if (!cur) return
      if (e.type === 'turn/end') { cur.seqEnd = Number(e.seq); cur.ended = true; done = true; return }
      if (e.type === 'user/message') {
        const k = e.data?.source?.kind; const t = textOf(e.data?.content)
        if (t && k === 'user') cur.parts.push({ role: 'user', text: t, seq: Number(e.seq) })
        else if (t && k === 'dsh-master' && e.data?.source?.form === 'relay') cur.parts.push({ role: 'relay', text: t, seq: Number(e.seq) })
      } else if (e.type === 'assistant/message') {
        const t = textOf(e.data?.message?.content); if (t) cur.parts.push({ role: 'assistant', text: t, seq: Number(e.seq) })
      }
    })
    return cur
  }

  async lastAssistantText(id: string): Promise<string | undefined> {
    let last: string | undefined
    try {
      await readEvents(this.ctx, id, e => {
        if (e.type !== 'assistant/message') return
        const t = (e.data?.message?.content ?? []).map((c: any) => c?.text ?? '').join('').trim()
        if (t) last = t
      })
    } catch { /* 读不到就算了 */ }
    return last
  }
}
