/**
 * G21（issue #1）：状态锁只认 pid，pid 被复用就锁死。
 * 规则（注入假探针逐条测）+ 真进程（真 ps / /proc / Get-Process）+ 降级模式（503、接管、工具桩）。
 *
 * 取自上游 fb33f9a（0.2.6）。两张清单（面板路由 / 总管工具）按我们自己这条线重算：
 * 我们没有 /api/dsh-master/models（模型清单走 master_models 工具），也没有 master_set_model。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { describe, it, expect, afterAll } from 'vitest'
import { tryStateLock, acquireStateLock, judge, forceUnlock, processStartedAt, pidAlive, systemProbe, StateDirLockedError, type LockProbe, type LockRecord } from '../src/lock.ts'
import { applyLocked, MASTER_TOOL_NAMES, PANEL_GET_ROUTES } from '../src/locked-mode.ts'
import { Core } from '../src/core.ts'
import { Delivery } from '../src/delivery.ts'
import { tmpdir, tmpStore, fakeClock, FakeDeliveryPort, FakeSessionPort } from './helpers.ts'

const T0 = Date.UTC(2026, 11, 3, 12, 0, 0)
const BOOT = T0 - 5 * 86400_000 // 5 天前开机
/** 假探针：pid → 启动时刻；不在表里 = 已死；值为 null = 活着但查不到启动时间。 */
function probe(procs: Record<number, number | null>, self = { pid: 100, startedAt: T0 - 3600_000 }): LockProbe & { startedAtCalls: number } {
  const p = {
    startedAtCalls: 0,
    now: () => T0, bootAt: () => BOOT, selfStartedAt: () => self.startedAt, host: () => 'h',
    alive: (pid: number) => pid in procs,
    startedAt: (pid: number) => { p.startedAtCalls++; const v = procs[pid]; return v === null || v === undefined ? undefined : v },
  }
  return p
}
const iso = (ms: number) => new Date(ms).toISOString()
const writeLock = (dir: string, rec: LockRecord) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify(rec)) }
const readLock = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, '.lock'), 'utf8'))

describe('G21 · 判陈旧的规则', () => {
  it('issue #1 回归：旧格式锁 {pid, at}，pid 活着但那个进程启动晚于写锁时间 ⇒ 接管', () => {
    const dir = tmpdir('g21-old-reused')
    // 锁 11-30 09:10 写的；pid 1097 现在是 12-01 01:38 才启动的无关进程（没重启过机器）
    writeLock(dir, { pid: 1097, at: iso(T0 - 30 * 3600_000) })
    const r = tryStateLock(dir, { pid: 100, probe: probe({ 1097: T0 - 10 * 3600_000 }) })
    expect(r.ok).toBe(true)
    expect(r.ok && r.takeover).toMatchObject({ reason: 'pid-reused', owner: { pid: 1097 } })
    expect(readLock(dir)).toMatchObject({ pid: 100, startedAt: T0 - 3600_000, bootAt: BOOT, host: 'h' })
  })
  it('旧格式锁，那个进程在写锁之前就在跑（就是持锁者）⇒ 锁住', () => {
    const dir = tmpdir('g21-old-same')
    writeLock(dir, { pid: 1097, at: iso(T0 - 30 * 3600_000) })
    const r = tryStateLock(dir, { pid: 100, probe: probe({ 1097: T0 - 31 * 3600_000 }) })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.locked).toMatchObject({ reason: 'same-process', owner: { pid: 1097 } })
    expect(readLock(dir).pid).toBe(1097) // 没动
  })
  it('新格式锁：启动时间对不上 ⇒ 接管；对得上（3 秒以内）⇒ 锁住', () => {
    const a = tmpdir('g21-new-diff'); writeLock(a, { pid: 7, at: iso(T0 - 600_000), startedAt: T0 - 700_000, bootAt: BOOT })
    expect(tryStateLock(a, { pid: 100, probe: probe({ 7: T0 - 300_000 }) })).toMatchObject({ ok: true, takeover: { reason: 'pid-reused' } })
    const b = tmpdir('g21-new-same'); writeLock(b, { pid: 7, at: iso(T0 - 600_000), startedAt: T0 - 700_000, bootAt: BOOT })
    expect(tryStateLock(b, { pid: 100, probe: probe({ 7: T0 - 700_000 + 1500 }) })).toMatchObject({ ok: false, locked: { reason: 'same-process' } })
  })
  it('锁写在本次开机之前 ⇒ 接管，而且不去查启动时间（不起子进程）', () => {
    const dir = tmpdir('g21-reboot')
    writeLock(dir, { pid: 1097, at: iso(BOOT - 3600_000) })
    const p = probe({ 1097: null })
    expect(tryStateLock(dir, { pid: 100, probe: p })).toMatchObject({ ok: true, takeover: { reason: 'rebooted' } })
    expect(p.startedAtCalls).toBe(0)
  })
  it('查不到启动时间（拒绝访问 / 没有 ps / 超时）⇒ 不接管，说明里写清楚原因和锁文件路径', () => {
    const dir = tmpdir('g21-unknown')
    writeLock(dir, { pid: 1097, at: iso(T0 - 600_000) })
    const r = tryStateLock(dir, { pid: 100, probe: probe({ 1097: null }) })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.locked.reason).toBe('unknown')
    expect(r.locked.message).toContain('查不到这个进程的启动时间')
    expect(r.locked.message).toContain(path.join(dir, '.lock'))
    expect(r.locked.message).toContain('接管')
    expect(r.locked.message).toContain('stateDir')
    expect(readLock(dir).pid).toBe(1097)
  })
  it('pid 已经不在 ⇒ 接管（以前的行为不变）', () => {
    const dir = tmpdir('g21-dead')
    writeLock(dir, { pid: 1097, at: iso(T0 - 600_000) })
    expect(tryStateLock(dir, { pid: 100, probe: probe({}) })).toMatchObject({ ok: true, takeover: { reason: 'dead' } })
  })
  it('同一进程（热替换）重入，不查启动时间', () => {
    const dir = tmpdir('g21-reenter')
    const p = probe({ 100: T0 - 3600_000 })
    const first = tryStateLock(dir, { pid: 100, probe: p })
    const again = tryStateLock(dir, { pid: 100, probe: p })
    expect(first.ok && again.ok).toBe(true)
    expect(p.startedAtCalls).toBe(0)
  })
  it('锁文件读不出来（写到一半崩了）⇒ 接管（以前的行为不变）', () => {
    const dir = tmpdir('g21-garbage'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, '.lock'), '{"pid":')
    expect(tryStateLock(dir, { pid: 100, probe: probe({}) })).toMatchObject({ ok: true, takeover: { reason: 'unreadable' } })
  })
  it('judge：开机判定有 60 秒宽限，启动时间有 3 秒宽限', () => {
    expect(judge({ pid: 1, at: iso(BOOT - 30_000) }, probe({ 1: BOOT - 40_000 }))).toMatchObject({ stale: false })
    expect(judge({ pid: 1, at: iso(T0) }, probe({ 1: T0 + 2_000 }))).toMatchObject({ stale: false })
    expect(judge({ pid: 1, at: iso(T0) }, probe({ 1: T0 + 4_000 }))).toMatchObject({ stale: true, reason: 'pid-reused' })
  })
  it('acquireStateLock 兼容旧调用：被占时抛 StateDirLockedError，带锁的信息', () => {
    const dir = tmpdir('g21-throw')
    writeLock(dir, { pid: 1097, at: iso(T0 - 600_000) })
    try { acquireStateLock(dir, 100, probe({ 1097: null })); throw new Error('没抛') }
    catch (e) { expect(e).toBeInstanceOf(StateDirLockedError); expect((e as StateDirLockedError).locked?.owner?.pid).toBe(1097) }
  })
  it('forceUnlock 只删当时看到的那一把', () => {
    const dir = tmpdir('g21-force'); const f = path.join(dir, '.lock')
    writeLock(dir, { pid: 5, at: 'a' })
    expect(forceUnlock(f, { pid: 5, at: 'b' })).toBe(false)
    expect(fs.existsSync(f)).toBe(true)
    expect(forceUnlock(f, { pid: 5, at: 'a' })).toBe(true)
    expect(fs.existsSync(f)).toBe(false)
  })
})

describe('G21 · 真进程（真 ps / /proc / Get-Process）', () => {
  const kids: number[] = []
  afterAll(() => { for (const p of kids) { try { process.kill(p) } catch {} } })
  const longChild = async () => {
    const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' })
    kids.push(c.pid!)
    await new Promise(r => setTimeout(r, 300))
    return c.pid!
  }
  it('读得到一个活进程的启动时间，误差在几秒以内', async () => {
    const before = Date.now()
    const pid = await longChild()
    const s = processStartedAt(pid)
    expect(s, `平台 ${process.platform}`).toBeDefined()
    expect(Math.abs(s! - before)).toBeLessThan(5_000)
    expect(processStartedAt(2_147_000_000)).toBeUndefined()
  }, 30_000)
  it('pid 被一个无关进程占着（它在写锁之后才启动）⇒ 真探针判陈旧、接管', async () => {
    const pid = await longChild()
    const dir = tmpdir('g21-real-reused')
    // 旧格式，锁写在它启动前 10 秒（别写更早：刚开机一两分钟的机器会把早于开机的锁按「重启过」接管，
    //  就测不到 pid-reused 这一支了 —— 上游客 5cb499b 就是修这个）
    writeLock(dir, { pid, at: iso(Date.now() - 10_000) })
    const r = tryStateLock(dir, { pid: process.pid })
    expect(r).toMatchObject({ ok: true, takeover: { reason: 'pid-reused' } })
    if (r.ok) r.release()
  }, 30_000)
  it('真的另一个进程持锁（启动时间对得上）⇒ 锁住', async () => {
    const pid = await longChild()
    const dir = tmpdir('g21-real-held')
    writeLock(dir, { pid, at: iso(Date.now()), startedAt: processStartedAt(pid)!, bootAt: systemProbe.bootAt() })
    expect(tryStateLock(dir, { pid: process.pid })).toMatchObject({ ok: false, locked: { reason: 'same-process' } })
  }, 30_000)
  it('pidAlive：自己活着、不存在的 pid 不活', () => {
    expect(pidAlive(process.pid)).toBe(true)
    expect(pidAlive(2_147_000_000)).toBe(false)
  })
})

/** 假宿主上下文：记录注册的路由、工具和事件处理。 */
function fakeCtx(agents: any[] = []) {
  const routes = new Map<string, (req: Request) => Promise<Response>>()
  const handlers = new Map<string, Function>()
  const disposers: Array<() => void> = []
  let restarts = 0
  const ctx = {
    effect: (fn: () => any) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    connection: { fetch: { register: (r: any) => { routes.set(`${r.methods[0]} ${r.path}`, r.fetch); return () => routes.delete(`${r.methods[0]} ${r.path}`) } } },
    agents: { list: () => agents },
    on: (ev: string, fn: Function) => { handlers.set(ev, fn) },
    fiber: { restart: async () => { restarts++ } },
  }
  return { ctx, routes, handlers, disposers, restarts: () => restarts }
}
const fakeAgent = (id: string, preset?: string) => {
  const tools = new Map<string, any>()
  return { id, session: { header: { agentPreset: preset } }, tools, ctx: { tools: { register: (t: any) => { tools.set(t.name, t); return () => tools.delete(t.name) } } } }
}
const post = (body: unknown) => new Request('http://dsh.internal/api/dsh-master/action', { method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-master': '1' }, body: JSON.stringify(body) })

describe('G21 · 降级模式', () => {
  const dir = tmpdir('g21-locked')
  /** 在测试里现取（别在收集阶段取：取锁出错会让整个文件收集失败，变异只报 no tests）。 */
  const lockedInfo = () => {
    writeLock(dir, { pid: 1097, at: iso(T0 - 600_000) })
    const r = tryStateLock(dir, { pid: 100, probe: probe({ 1097: null }) })
    expect(r.ok, '应该锁住').toBe(false)
    if (r.ok) throw new Error('应该锁住')
    return r.locked
  }

  it('看板接口全部回 503 + 原因；日志写了原因', async () => {
    const locked = lockedInfo()
    const f = fakeCtx(); const logs: string[] = []
    applyLocked(f.ctx, locked, { isMaster: () => false, log: m => logs.push(m) })
    for (const p of PANEL_GET_ROUTES) {
      const res = await f.routes.get(`GET ${p}`)!(new Request(`http://dsh.internal${p}`))
      expect(res.status, p).toBe(503)
      const v = await res.json()
      expect(v).toMatchObject({ code: 'state-locked', lockFile: path.join(dir, '.lock'), owner: { pid: 1097 } })
      expect(v.error).toContain('dsh-master 没有启动')
    }
    expect(logs[0]).toContain('被进程 1097')
  })
  it('总管会话挂上 master_* 桩（调用回原因，不是 unknown tool）；普通会话不挂', async () => {
    const locked = lockedInfo()
    const master = fakeAgent('master'); const projMaster = fakeAgent('p1.master', 'dsh-master-master'); const other = fakeAgent('random')
    const f = fakeCtx([master, other])
    applyLocked(f.ctx, locked, { isMaster: (a: any) => a.id === 'master' || a.session?.header?.agentPreset === 'dsh-master-master', log: () => {} })
    f.handlers.get('agent/created')!({ agent: projMaster })
    expect([...master.tools.keys()].sort()).toEqual([...MASTER_TOOL_NAMES].sort())
    expect([...projMaster.tools.keys()].sort()).toEqual([...MASTER_TOOL_NAMES].sort())
    expect(other.tools.size).toBe(0)
    await expect(master.tools.get('master_sessions').execute({})).rejects.toThrow(/dsh-master 没有启动.*接管/s)
    for (const d of f.disposers) d()
    expect(master.tools.size).toBe(0) // 卸载时摘掉
  })
  it('接管：不带确认 ⇒ 400；锁变了 ⇒ 409 不删；确认 ⇒ 删锁、重新加载插件', async () => {
    const locked = lockedInfo()
    const f = fakeCtx()
    applyLocked(f.ctx, locked, { isMaster: () => false, log: () => {} })
    const act = f.routes.get('POST /api/dsh-master/action')!
    expect((await act(post({ action: 'takeover' }))).status).toBe(400)
    writeLock(dir, { pid: 2222, at: 'x' }) // 别的 DSH 刚换上了新锁
    expect((await act(post({ action: 'takeover', confirm: true }))).status).toBe(409)
    expect(readLock(dir).pid).toBe(2222)
    writeLock(dir, locked.owner!) // 还是当时那一把
    const res = await act(post({ action: 'takeover', confirm: true }))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: true, restarting: true })
    expect(fs.existsSync(path.join(dir, '.lock'))).toBe(false)
    await new Promise(r => setTimeout(r, 400))
    expect(f.restarts()).toBe(1)
  })
  it('接管要过同源检查（没有 x-dsh-master 头 ⇒ 403）', async () => {
    const locked = lockedInfo()
    const f = fakeCtx()
    applyLocked(f.ctx, locked, { isMaster: () => false, log: () => {} })
    const res = await f.routes.get('POST /api/dsh-master/action')!(new Request('http://dsh.internal/api/dsh-master/action', { method: 'POST', body: '{"action":"takeover","confirm":true}' }))
    expect(res.status).toBe(403)
  })
})

describe('G21 · 清单和正常模式对得上', () => {
  it('MASTER_TOOL_NAMES = 总管在正常模式下的 master_* 工具（全部可选功能打开）', async () => {
    const store = tmpStore('g21-tools'); const clock = fakeClock()
    const core = new Core(store, new Delivery(store, new FakeDeliveryPort(), clock), new FakeSessionPort(), clock, {
      idleGraceMs: 1000, tag: () => ({}) as any, doctor: () => ({ problems: [] }), pause: async () => ({}) as any,
    })
    await core.ensureMaster(tmpdir('g21-mcwd'))
    const names = core.toolsFor(core.masterId).map(t => t.name).filter(n => n.startsWith('master_'))
    expect([...MASTER_TOOL_NAMES].sort()).toEqual([...names].sort())
  })
  it('PANEL_GET_ROUTES = index.ts 里注册的全部 GET 接口', () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, '../src/index.ts'), 'utf8')
    const reg = [...src.matchAll(/getRoute\('([^']+)'/g)].map(m => m[1])
    expect([...PANEL_GET_ROUTES].sort()).toEqual([...new Set(reg)].sort())
  })
})
