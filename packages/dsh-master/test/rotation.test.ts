import { describe, it, expect, beforeEach } from 'vitest'
import { Core, MASTER_ID } from '../src/core.ts'
import { Delivery } from '../src/delivery.ts'
import { tmpStore, tmpdir, fakeClock, FakeDeliveryPort, FakeSessionPort } from './helpers.ts'

/**
 * 0.2.6：
 * - 成员的权限预设按配置落到会话上（改配置不用重建会话）。
 * - 一件任务一个成员：往「已经交过重任务」的成员再派重任务会被拒；
 *   会话压缩过 2 次 / 接过 10 次活也会被拒；reuse: true 可以强来。
 */
function setup(preset = 'danger-full-access') {
  const root = tmpdir('rotroot')
  const store = tmpStore('rotation'); const dport = new FakeDeliveryPort(); const sport = new FakeSessionPort(); const clock = fakeClock()
  const core = new Core(store, new Delivery(store, dport, clock), sport, clock, {
    idleGraceMs: 2000, memberPreset: preset, projectRoot: root, memberPrefix: 'exec-', timer: () => () => {},
  })
  return { store, dport, sport, clock, core, root }
}
const tool = (core: Core, caller: string, name: string) => {
  const t = core.toolsFor(caller).find(x => x.name === name)
  if (!t) throw new Error(`${caller} 没有工具 ${name}`)
  return (args: unknown) => t.run(args, caller)
}
const heavy = (to: string, task = 'T001', extra: Record<string, unknown> = {}) => ({
  task, kind: 'heavy', title: '做点东西', to, gate: 'G1', text: '按任务书做',
  expected: '1 小时', output: 'C:/tmp/out', resume: '从上次的文件接着做', ...extra,
})

describe('会话轮换 · 一件任务一个成员', () => {
  let s: ReturnType<typeof setup>
  beforeEach(async () => {
    s = setup()
    await s.core.ensureMaster(tmpdir('rotcwd'))
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', title: 'A' })
  })

  it('成员建会话时用配置里的权限预设', () => {
    expect(s.sport.presetOf.get('exec-a')).toBe('danger-full-access')
  })

  it('成员被唤醒时把配置的预设落到已有会话上', () => {
    s.store.setMeta('perm:exec-a', 'workspace-write/-')
    s.core.onStatus('exec-a', 'running')
    expect(s.sport.applied).toContainEqual({ id: 'exec-a', preset: 'danger-full-access', approval: undefined })
  })

  it('交过一件重任务以后再派重任务 ⇒ 被拒，提示换新成员', async () => {
    await tool(s.core, MASTER_ID, 'master_dispatch')(heavy('a'))
    await tool(s.core, MASTER_ID, 'master_review')({ task: 'T001', verdict: '通过', notes: '看过了', final: true })
    await expect(tool(s.core, MASTER_ID, 'master_dispatch')(heavy('a', 'T002')))
      .rejects.toThrow(/一件重任务一个成员/)
  })

  it('reuse: true 可以沿用同一个会话', async () => {
    await tool(s.core, MASTER_ID, 'master_dispatch')(heavy('a'))
    await tool(s.core, MASTER_ID, 'master_review')({ task: 'T001', verdict: '通过', notes: '看过了', final: true })
    const r = await tool(s.core, MASTER_ID, 'master_dispatch')(heavy('a', 'T002', { reuse: true, handoff: { files: 'src/a', reached: 'G1', output: 'out', next: 'G2' } }))
    expect(r).toMatchObject({ task: 'T002', to: 'exec-a' })
  })

  it('压缩过 2 次 ⇒ 再派活被拒；reuse 能过', async () => {
    await tool(s.core, MASTER_ID, 'master_dispatch')(heavy('a'))
    s.core.onCompaction('exec-a', 'm1')
    s.core.onCompaction('exec-a', 'm2')
    await expect(tool(s.core, MASTER_ID, 'master_dispatch')(heavy('a')))
      .rejects.toThrow(/上下文太长/)
    await expect(tool(s.core, MASTER_ID, 'master_dispatch')(heavy('a', 'T001', { reuse: true, handoff: { files: 'src/a', reached: 'G1', output: 'out', next: 'G2' } })))
      .resolves.toMatchObject({ to: 'exec-a' })
  })

  it('同一个任务的下一个闸门不算「接着做新任务」（可以继续派）', async () => {
    await tool(s.core, MASTER_ID, 'master_dispatch')(heavy('a'))
    const r = await tool(s.core, MASTER_ID, 'master_dispatch')(heavy('a', 'T001', { gate: 'G2' }))
    expect(r).toMatchObject({ task: 'T001', to: 'exec-a' })
  })
})
