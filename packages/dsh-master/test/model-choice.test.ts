import fs from 'node:fs'
import { describe, it, expect, beforeEach } from 'vitest'
import { Core, MASTER_ID } from '../src/core.ts'
import { Delivery } from '../src/delivery.ts'
import { tmpStore, tmpdir, fakeClock, FakeDeliveryPort, FakeSessionPort } from './helpers.ts'

/** 总管给成员挑模型：候选 = 宿主授权清单（设置 → 子智能体 → 模型选择）。 */
function setup() {
  const store = tmpStore('model'); const dport = new FakeDeliveryPort(); const sport = new FakeSessionPort(); const clock = fakeClock()
  const timers: Array<{ fn: () => void; at: number }> = []
  const core = new Core(store, new Delivery(store, dport, clock), sport, clock, {
    idleGraceMs: 2000, timer: (fn, ms) => { const t = { fn, at: clock() + ms }; timers.push(t); return () => { timers.splice(timers.indexOf(t), 1) } },
  })
  const runTimers = async () => { const due = timers.filter(t => t.at <= clock()); for (const t of due) { timers.splice(timers.indexOf(t), 1); t.fn() } await new Promise(r => setTimeout(r, 5)) }
  return { store, dport, sport, clock, core, timers, runTimers }
}
const tool = (core: Core, caller: string, name: string) => {
  const t = core.toolsFor(caller).find(x => x.name === name)
  if (!t) throw new Error(`${caller} 没有工具 ${name}`)
  return (args: unknown) => t.run(args, caller)
}

describe('成员模型 · 总管自己挑', () => {
  let s: ReturnType<typeof setup>
  beforeEach(async () => {
    s = setup()
    await s.core.ensureMaster(tmpdir('mcwd'))
    s.sport.models = [
      { provider: 'wb-proxy', model: 'space-bunny', name: 'Space Bunny' },
      { provider: 'wb-proxy', model: 'minimax-m3.1-flash', name: 'MiniMax Flash' },
    ]
  })

  it('master_models 只列宿主授权清单里的模型', async () => {
    const out = await tool(s.core, MASTER_ID, 'master_models')({}) as { models: { provider: string; model: string; name?: string }[] }
    expect(out.models.map(m => `${m.provider}/${m.model}`)).toEqual(['wb-proxy/space-bunny', 'wb-proxy/minimax-m3.1-flash'])
    expect(out.models[0]?.name).toBe('Space Bunny')
  })

  it('master_spawn 带 model ⇒ 那个成员会话用这个模型', async () => {
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'wb-proxy/minimax-m3.1-flash' })
    expect(s.sport.chosen.get('exec-a')).toEqual({ provider: 'wb-proxy', model: 'minimax-m3.1-flash' })
  })

  it('不同成员可以挑不同模型', async () => {
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'space-bunny' })
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'b', cwd: tmpdir('b'), title: 'B', model: 'minimax-m3.1-flash' })
    expect(s.sport.chosen.get('exec-a')).toEqual({ provider: 'wb-proxy', model: 'space-bunny' })
    expect(s.sport.chosen.get('exec-b')).toEqual({ provider: 'wb-proxy', model: 'minimax-m3.1-flash' })
  })

  it('只写模型名也行（同一个模型名在清单里只出现一次）', async () => {
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'space-bunny' })
    expect(s.sport.chosen.get('exec-a')).toEqual({ provider: 'wb-proxy', model: 'space-bunny' })
  })

  it('没写 model ⇒ 不指定模型（跟随总管/默认）', async () => {
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A' })
    expect(s.sport.chosen.get('exec-a')).toBeUndefined()
  })

  it('清单外的模型被拒，报错里列出可选的', async () => {
    await expect(tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'gpt-9' }))
      .rejects.toThrow(/不在授权清单里.*space-bunny/s)
  })

  it('宿主没授权任何模型 ⇒ 不能挑', async () => {
    s.sport.models = []
    await expect(tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'space-bunny' }))
      .rejects.toThrow(/没有授权可挑的模型/)
  })

  it('挑的模型记进花名册（master_sessions 看得到）', async () => {
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'minimax-m3.1-flash' })
    const out = await tool(s.core, MASTER_ID, 'master_sessions')({}) as { sessions: { id: string; model?: string; modelLive?: boolean }[] }
    // G20 起花名册里的 model 是 'provider/model' 字符串（之前是 { provider, model } 对象）；modelLive=false = 会话没加载，显示的是最后一次指定的
    expect(out.sessions.find(x => x.id === 'exec-a')?.model).toBe('wb-proxy/minimax-m3.1-flash')
  })

  it('换模型：master_set_model 只改那个成员，并记一条 session/model 事件', async () => {
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'minimax-m3.1-flash' })
    const out = await tool(s.core, MASTER_ID, 'master_set_model')({ name: 'a', model: 'wb-proxy/space-bunny' }) as any
    expect(out.model).toEqual({ provider: 'wb-proxy', model: 'space-bunny' })
    expect(out.from).toEqual({ provider: 'wb-proxy', model: 'minimax-m3.1-flash' })
    const ev = s.store.events({ session: 'exec-a', type: 'session/model' }).at(-1)!
    expect(JSON.parse(ev.data)).toMatchObject({ via: 'set', to: 'wb-proxy/space-bunny', from: 'wb-proxy/minimax-m3.1-flash' })
  })
})

// PR #2 评审补的三条：歧义不静默取第一个、不支持的宿主别留半成品、指引别指向不存在的配置键。
describe('成员模型 · 评审补的', () => {
  let s: ReturnType<typeof setup>
  beforeEach(async () => {
    s = setup()
    await s.core.ensureMaster(tmpdir('mcwd2'))
    s.sport.models = [
      { provider: 'wb-proxy', model: 'space-bunny' },
      { provider: 'other-relay', model: 'space-bunny' }, // 同名，两个 provider
      { provider: 'wb-proxy', model: 'minimax-m3.1-flash' },
    ]
  })

  it('只写模型名、但清单里两个 provider 都有这个名字 ⇒ 拒绝，让人写 provider/model', async () => {
    await expect(tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'space-bunny' }))
      .rejects.toThrow(/不止一个.*provider\/model/s)
    expect(s.sport.ensured).not.toContain('exec-a') // 什么都没建（只有 beforeEach 建的总管）
  })

  it('写全 provider/model 就能选（同名不再歧义）', async () => {
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'other-relay/space-bunny' })
    expect(s.sport.chosen.get('exec-a')).toEqual({ provider: 'other-relay', model: 'space-bunny' })
  })

  it('宿主不支持只给一个会话选模型（0.2.1）⇒ 建任何东西之前就拒，不留半成品', async () => {
    s.sport.supported = false
    await expect(tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'wb-proxy/minimax-m3.1-flash' }))
      .rejects.toThrow(/不支持只给一个会话选模型.*0\.2\.2/s)
    expect(s.sport.ensured).not.toContain('exec-a')
    expect(s.store.getSession('exec-a')).toBeUndefined() // 花名册里也没有
  })

  it('清单空的指引写真实的配置位置，不提不存在的 modelCatalog', async () => {
    s.sport.models = []
    const err = await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'x' }).catch(e => String(e.message))
    expect(err).toContain('子智能体')
    expect(err).toContain('memberModels.allowed')
    expect(err).not.toContain('modelCatalog')
  })
})
