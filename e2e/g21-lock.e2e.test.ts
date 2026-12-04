/**
 * G21（公开库 issue #1）：宿主没释放状态锁（崩溃 / 被强杀）后，锁里的旧 pid 被无关进程复用，插件就拒绝激活、master_* 全变 unknown tool。
 * A 支：陈旧锁（旧格式 {pid, at}，pid 现在是一个写锁之后才启动的无关进程）⇒ 插件自动接管、正常激活，事件里有 state/lock-takeover。
 * B 支：锁真被另一个活进程占着（新格式、启动时间对得上）⇒ 降级模式：看板接口 503 + 原因、看板横幅、master_* 回原因（不是 unknown tool）；
 *       用户在看板上确认「接管」⇒ 删锁、宿主重新加载插件、恢复正常。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { it, expect, afterAll } from 'vitest'
import { createSandbox, launchChrome, freePort, type Sandbox, type CdpPage, E2E_WORK, E2E_SANDBOX } from '@dsh-master/testkit'
import { processStartedAt, systemProbe } from '../packages/dsh-master/src/lock.ts'

const ROOT = path.resolve(import.meta.dirname, '..')
// Windows 上 npm 全局只给 .cmd 垫片，execFileSync 不加 shell 解析不到（ENOENT）
const hostVersion = execFileSync('dsh', ['--version'], { encoding: 'utf8', shell: process.platform === 'win32' }).trim()
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const cleanups: Array<() => Promise<void> | void> = []
afterAll(async () => { for (const f of cleanups.reverse()) await Promise.resolve(f()).catch(() => {}) })
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' } }
const tokenOf = (sb: Sandbox) => {
  const logs = fs.readdirSync(sb.logDir).filter(f => f.startsWith('dsh.')).map(f => path.join(sb.logDir, f)).sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs)
  return [...fs.readFileSync(logs.at(-1)!, 'utf8').matchAll(/token=([A-Za-z0-9_-]+)/g)].at(-1)![1]!
}
/** 一个和 DSH 无关、一直活着的进程（模拟复用了旧 pid 的那个）。 */
const unrelated = async (): Promise<ChildProcess> => {
  const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], { stdio: 'ignore' })
  cleanups.push(() => { if (c.pid && alive(c.pid)) process.kill(c.pid, 'SIGKILL') })
  await sleep(500)
  return c
}

it(`G21：陈旧锁自动接管；真被占着时降级 + 看板接管（DSH ${hostVersion}）`, async () => {
  const sb = await createSandbox({ name: 'g21-lock', root: E2E_SANDBOX, plugins: [path.join(ROOT, 'packages/dsh-master')] })
  cleanups.push(() => sb.dispose())
  const lock = path.join(sb.home, 'dsh-master', '.lock')
  const readLock = () => JSON.parse(fs.readFileSync(lock, 'utf8'))
  const ready = () => sb.get<{ ready: boolean; locked?: boolean }>('/dsh-master-debug/ready')

  // 0. 正常起一次（建出总管会话），锁是新格式
  await sb.start()
  const first = readLock()
  // Windows 上沙盒是经 .cmd 垫片起的，sb.pid() 是壳进程、不是真宿主 —— 以锁里记的、活着的那个 pid 为准
  expect(alive(first.pid), `锁里的 pid ${first.pid} 应该活着`).toBe(true)
  expect(typeof first.startedAt).toBe('number')
  expect(typeof first.bootAt).toBe('number')

  // ── A 支：强杀 ⇒ 锁留下；pid 换成一个写锁之后才启动的无关进程，旧格式 {pid, at} ⇒ 自动接管 ──
  await sb.stop('SIGKILL')
  expect(fs.existsSync(lock)).toBe(true)
  const other = await unrelated()
  // 锁写在 1 分钟前（真实情况里复用总是隔很久；测试里起停只隔一两秒，会落进 3 秒的宽限）
  fs.writeFileSync(lock, JSON.stringify({ pid: other.pid, at: new Date(Date.now() - 60_000).toISOString() }))
  await sb.start()
  expect(await ready()).toEqual({ ready: true })
  expect(readLock().pid).not.toBe(other.pid) // 换成了新宿主的
  expect(alive(readLock().pid)).toBe(true)
  const ev = await sb.get<any[]>('/dsh-master-debug/events?type=state/lock-takeover')
  expect(ev.at(-1)?.data).toMatchObject({ reason: 'pid-reused', owner: { pid: other.pid } })

  // ── B 支：锁真被另一个活进程占着（新格式、启动时间对得上）⇒ 降级模式 ──
  await sb.stop() // 正常停机会释放锁
  // Windows 没有优雅停机信号（kill 走 TerminateProcess），清理钩子不跑、锁会留下 —— 这里手工模拟「上次是正常退出的」
  if (process.platform === 'win32') fs.rmSync(lock, { force: true })
  expect(fs.existsSync(lock)).toBe(false)
  const holder = await unrelated()
  fs.writeFileSync(lock, JSON.stringify({ pid: holder.pid, at: new Date().toISOString(), startedAt: processStartedAt(holder.pid!), bootAt: Math.round(systemProbe.bootAt()), host: 'other-host' }))
  await sb.start()
  expect(await ready()).toEqual({ ready: true, locked: true })
  expect(readLock().pid).toBe(holder.pid) // 没动别人的锁

  // master_* 回原因（不是 unknown tool）
  const tag = `g21-call-${Date.now()}`
  await sb.post('/dsh-master-debug/prompt', { sessionId: 'master', text: `${tag}\nCALL master_sessions {}` })
  const res = await sb.waitFor('master_sessions 的结果', async () => (await sb.get<any[]>('/dsh-master-debug/history?sessionId=master')).filter(e => e.type === 'tool/result').at(-1), 30_000)
  const txt = String(res.data)
  expect(txt).not.toMatch(/unknown tool|not found|未知工具/i)
  expect(txt).toContain('dsh-master 没有启动')
  expect(txt).toContain(String(holder.pid))

  // 看板：接口 503 + 原因；横幅；确认后接管
  const chrome = await launchChrome({ port: await freePort(), profileDir: path.join(E2E_WORK, `g21-chrome-${Date.now()}`) })
  cleanups.push(() => chrome.kill())
  const p: CdpPage = await chrome.page(); await p.size(1280, 860)
  await p.open(`${sb.url}/?token=${tokenOf(sb)}`, 5000)
  const api = await p.ev<any>(`fetch('/api/dsh-master/state',{credentials:'same-origin'}).then(async r=>({status:r.status,body:await r.json()}))`)
  expect(api.status).toBe(503)
  expect(api.body).toMatchObject({ code: 'state-locked', owner: { pid: holder.pid } })
  await p.ev(`(()=>{const el=[...document.querySelectorAll('*')].find(e=>e.children.length===0&&e.textContent.trim()==='继续');el&&(el.closest('button')||el).click()})()`); await sleep(600)
  await p.waitFor('左侧入口', `!!document.querySelector('[aria-label*="总管看板"]')`)
  await p.ev(`document.querySelector('[aria-label*="总管看板"]').click()`)
  await p.waitFor('被锁住横幅', `!!document.querySelector('[data-testid="dshm-locked"]')`, 20_000)
  const banner = await p.ev<string>(`document.querySelector('[data-testid="dshm-locked"]').innerText`)
  expect(banner).toContain(String(holder.pid))
  expect(banner).toContain('接管')
  if (process.env.G21_SHOT) await p.shot(process.env.G21_SHOT)
  await p.ev(`window.confirm = () => true; document.querySelector('[data-testid="dshm-takeover"]').click()`)
  await p.waitFor('接管结果', `!!document.querySelector('[data-testid="dshm-takeover-msg"]')`, 15_000)
  const msg = await p.ev<string>(`document.querySelector('[data-testid="dshm-takeover-msg"]').innerText`)
  console.log('[g21] 接管结果', msg)
  expect(msg).toMatch(/已接管|已删除锁/)
  if (/正在重新加载/.test(msg)) {
    // 宿主按当前配置重新加载插件 ⇒ 正常模式，锁换成宿主自己的
    await sb.waitFor('重新加载后正常就绪', async () => { const r = await ready().catch(() => undefined); return r?.ready === true && !r.locked ? r : undefined }, 60_000)
    expect(readLock().pid).not.toBe(holder.pid)
    expect(alive(readLock().pid)).toBe(true)
    await p.waitFor('横幅消失', `!document.querySelector('[data-testid="dshm-locked"]')`, 20_000)
  } else {
    // 宿主不支持就地重新加载：锁已删，重启宿主后正常
    expect(fs.existsSync(lock)).toBe(false)
    await sb.restart()
    expect(await ready()).toEqual({ ready: true })
  }
}, 300_000)
