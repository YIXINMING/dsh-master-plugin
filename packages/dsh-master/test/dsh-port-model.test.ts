import { describe, it, expect } from 'vitest'
import { DshPorts } from '../src/dsh-port.ts'

/**
 * G20 宿主适配层（假 ctx）：调用顺序、sessionModel 走哪个接口、授权清单的来源、目录只放有值字段。
 * 「真的只改这个会话、不改全局默认」要真宿主，在 e2e/g19-model.e2e.test.ts。
 */
function fakeCtx(o: { agentModel?: boolean; service?: unknown; serviceThrows?: boolean; describe?: unknown[]; catalog?: unknown } = {}) {
  const calls: string[] = []
  const agents = new Map<string, any>()
  const mkAgent = (id: string) => {
    let cur = { provider: 'mock', model: 'mock-1' }
    const a: any = { id, session: { id }, status: 'idle' }
    if (o.agentModel !== false) a.model = { select: (r: any) => { calls.push(`agent.select:${id}:${r.provider}/${r.model}`); cur = { provider: r.provider, model: r.model } }, current: () => ({ ...cur, reasoningEffort: undefined }) }
    return a
  }
  const ctx: any = {
    on() {},
    agents: { get: (id: string) => agents.get(id) },
    sessionPersistence: { flush: async () => { calls.push('flush') } },
    workspaceRegistry: { create: async () => ({ id: 'ws1' }) },
    permissionPresets: { set: (_s: unknown, p: string) => { calls.push(`preset:${p}`) } },
    sessionController: {
      resolveAgent: async (id: string) => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } },
      create: async ({ sessionId }: any) => { calls.push(`create:${sessionId}`); agents.set(sessionId, mkAgent(sessionId)) },
      rename: async () => { calls.push('rename') },
      selectModel: async (r: any) => { calls.push(`ctrl.selectModel:${r.provider}/${r.model}`) },
      modelCatalog: async () => o.catalog ?? { routableProviders: ['mock'], groups: [{ id: 'mock', name: 'Mock', models: [{ id: 'mock-1', name: 'Mock 1', description: undefined }, { id: 'mock-2', name: 'Mock 2' }] }, { id: 'dead', models: [{ id: 'x' }] }] },
    },
    get: (name: string) => {
      if (name === 'subagentModelSelection' && o.service !== undefined) return { current: () => { if (o.serviceThrows) throw new Error('enabled but empty'); return o.service } }
      if (name === 'settings' && o.describe) return { describe: () => o.describe }
      return undefined
    },
  }
  return { ctx, calls, agents }
}
const input = (model?: { provider: string; model: string }) => ({ id: 'exec-a', cwd: '/tmp', title: 'A', role: 'exec' as const, preset: 'workspace-write', ...(model ? { model } : {}) })

describe('DshPorts · 成员模型（假宿主）', () => {
  it('新建成员带 model：先设权限预设，再用 agent.model.select（不调 sessionController.selectModel，不改默认）', async () => {
    const f = fakeCtx(); const p = new DshPorts(f.ctx, { permissionPreset: 'danger-full-access' })
    await p.ensureSession(input({ provider: 'mock', model: 'mock-2' }))
    expect(f.calls).toEqual(['create:exec-a', 'rename', 'preset:workspace-write', 'agent.select:exec-a:mock/mock-2', 'flush'])
  })

  it('sessionModel（旧配置）：0.2.2 起也走 agent.model.select，不改默认', async () => {
    const f = fakeCtx(); const p = new DshPorts(f.ctx, { permissionPreset: 'x', sessionModel: { provider: 'mock', model: 'mock-2' } })
    await p.ensureSession(input())
    expect(f.calls).toContain('agent.select:exec-a:mock/mock-2')
    expect(f.calls.some(c => c.startsWith('ctrl.selectModel'))).toBe(false)
  })

  it('sessionModel 在 0.2.1（没有 agent.model）上照旧用 selectModel；成员自己的 model 优先于 sessionModel', async () => {
    const f = fakeCtx({ agentModel: false }); const p = new DshPorts(f.ctx, { permissionPreset: 'x', sessionModel: { provider: 'mock', model: 'mock-2' } })
    await p.ensureSession(input())
    expect(f.calls).toContain('ctrl.selectModel:mock/mock-2')
    const g = fakeCtx(); const q = new DshPorts(g.ctx, { permissionPreset: 'x', sessionModel: { provider: 'mock', model: 'mock-2' } })
    await q.ensureSession(input({ provider: 'mock', model: 'mock-1' }))
    expect(g.calls.filter(c => c.includes('select'))).toEqual(['agent.select:exec-a:mock/mock-1'])
  })

  it('0.2.1：modelSupported=false；selectModel 抛错、预设已经设上', async () => {
    const f = fakeCtx({ agentModel: false }); const p = new DshPorts(f.ctx, { permissionPreset: 'x' })
    await p.ensureSession(input())
    expect(await p.modelSupported('exec-a')).toBe(false)
    await expect(p.selectModel('exec-a', { provider: 'mock', model: 'mock-2' })).rejects.toThrow(/0\.2\.2/)
    expect(f.calls).toContain('preset:workspace-write')
    expect(await p.modelSupported('nobody')).toBe(false)
  })

  it('selectModel / currentModel：返回换之前的；currentModel 只给 provider / model', async () => {
    const f = fakeCtx(); const p = new DshPorts(f.ctx, { permissionPreset: 'x' })
    await p.ensureSession(input())
    expect(await p.modelSupported('exec-a')).toBe(true)
    expect(p.currentModel('exec-a')).toEqual({ provider: 'mock', model: 'mock-1' })
    expect(await p.selectModel('exec-a', { provider: 'mock', model: 'mock-2' })).toEqual({ from: { provider: 'mock', model: 'mock-1' } })
    expect(p.currentModel('exec-a')).toEqual({ provider: 'mock', model: 'mock-2' })
    expect(p.currentModel('cold')).toBeUndefined()
  })

  it('catalogModels：只要 routableProviders 里的提供方，只放有值字段', async () => {
    const p = new DshPorts(fakeCtx().ctx, { permissionPreset: 'x' })
    const c = await p.catalogModels()
    expect(c).toStrictEqual([{ provider: 'mock', model: 'mock-1', name: 'Mock 1', providerName: 'Mock' }, { provider: 'mock', model: 'mock-2', name: 'Mock 2', providerName: 'Mock' }])
    expect(JSON.stringify(c)).not.toMatch(/description|undefined/)
  })

  it('授权清单：插件配置 memberModels 优先（带 note），不看宿主设置', async () => {
    const f = fakeCtx({ service: { enabled: true, allowedModels: [{ provider: 'mock', model: 'mock-1' }] } })
    const p = new DshPorts(f.ctx, { permissionPreset: 'x', memberModels: [{ provider: 'mock', model: 'mock-2', note: '贵' }, { provider: 'gone', model: 'y' }] })
    expect(await p.allowedModels()).toStrictEqual({ source: 'config', models: [{ provider: 'mock', model: 'mock-2', name: 'Mock 2', note: '贵', available: true }, { provider: 'gone', model: 'y', available: false }] })
  })

  it('授权清单：没配置 ⇒ 宿主服务 subagentModelSelection；关着 ⇒ 空', async () => {
    const on = new DshPorts(fakeCtx({ service: { enabled: true, allowedModels: [{ provider: 'mock', model: 'mock-1' }] } }).ctx, { permissionPreset: 'x' })
    expect(await on.allowedModels()).toStrictEqual({ source: 'host', models: [{ provider: 'mock', model: 'mock-1', name: 'Mock 1', available: true }] })
    const off = new DshPorts(fakeCtx({ service: { enabled: false, allowedModels: [{ provider: 'mock', model: 'mock-1' }] } }).ctx, { permissionPreset: 'x' })
    expect(await off.allowedModels()).toEqual({ source: 'none', models: [] })
  })

  it('授权清单：宿主服务读不到 / 抛错 ⇒ 退回 settings.describe()', async () => {
    const row = { ns: 'subagent-model-selection-settings', value: { enabled: true, allowedModels: [{ provider: 'mock', model: 'mock-2' }, { provider: '', model: 'bad' }] } }
    const noSvc = new DshPorts(fakeCtx({ describe: [row] }).ctx, { permissionPreset: 'x' })
    expect((await noSvc.allowedModels()).models.map(m => m.model)).toEqual(['mock-2'])
    const throws = new DshPorts(fakeCtx({ service: {}, serviceThrows: true, describe: [row] }).ctx, { permissionPreset: 'x' })
    expect((await throws.allowedModels()).models.map(m => m.model)).toEqual(['mock-2'])
  })
})
