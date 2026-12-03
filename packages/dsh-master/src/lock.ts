/**
 * 状态目录防双开：两个 DSH 进程不能同时用同一个 dsh-master 状态目录。同一进程（热替换）可以重入。
 *
 * G21（issue #1）：宿主没走正常停机（崩溃、被强杀、断电）时锁留在盘上；锁里的 pid 之后被任何进程用上，
 * 只看「pid 活着」就会判成被占用、插件整个不激活。现在锁里多记持锁进程的启动时间和开机时间，冲突时核
 * 「占着这个 pid 的是不是当初写锁的那个进程」：
 *   a. 锁写在本次开机之前 ⇒ 陈旧（不起子进程）；
 *   b. 查那个 pid 的启动时间：和锁里记的对不上（新格式），或者晚于写锁时间（0.2.4 / 0.2.5 写的旧格式）⇒ 陈旧；
 *   c. 查不到（拒绝访问、没有 ps、超时）⇒ 不接管：宁可锁住、把原因说清楚，也不让两个宿主同写一个库。
 * 不拿命令行做判据（随 dsh 版本、桌面端、node 路径变，误判成「不是 DSH」的代价是两个宿主同写）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

export class StateDirLockedError extends Error {
  constructor(message: string, readonly locked?: LockedInfo) { super(message) }
}

/** 锁文件内容。0.2.4 / 0.2.5 只有 pid 和 at。 */
export interface LockRecord { pid: number; at?: string; startedAt?: number; bootAt?: number; host?: string }

/** 判断要用到的系统信息；测试注入假的。 */
export interface LockProbe {
  now(): number
  /** 本次开机时刻（毫秒）。 */
  bootAt(): number
  /** 本进程的启动时刻（毫秒）。 */
  selfStartedAt(): number
  host(): string
  alive(pid: number): boolean
  /** 那个 pid 的启动时刻（毫秒）；查不到 ⇒ undefined。 */
  startedAt(pid: number): number | undefined
}

export interface LockedInfo {
  lockFile: string
  owner: LockRecord | null
  /** 占着那个 pid 的进程的启动时刻（查得到才有）。 */
  ownerStartedAt?: number
  reason: 'same-process' | 'unknown'
  message: string
}

export type LockResult =
  | { ok: true; release: () => void; takeover?: { owner: LockRecord; reason: string } }
  | { ok: false; locked: LockedInfo }

/** 重启判定的宽限：开机时刻按秒取整、时钟微调都在这个范围里。 */
const BOOT_SLACK_MS = 60_000
/** 启动时间比较的宽限：macOS ps 只精确到秒，Linux 的开机时刻按秒取整。 */
const START_SLACK_MS = 3_000

export type Verdict = { stale: true; reason: 'dead' | 'rebooted' | 'pid-reused' } | { stale: false; reason: 'same-process' | 'unknown'; ownerStartedAt?: number }

/** 锁里的 pid 是不是还是当初写锁的那个进程（pid ≠ 自己时调用）。 */
export function judge(lock: LockRecord, probe: LockProbe): Verdict {
  if (!probe.alive(lock.pid)) return { stale: true, reason: 'dead' }
  const at = lock.at ? Date.parse(lock.at) : NaN
  const written = Number.isFinite(at) ? at : undefined
  if (written !== undefined && written < probe.bootAt() - BOOT_SLACK_MS) return { stale: true, reason: 'rebooted' }
  const s = probe.startedAt(lock.pid)
  if (s === undefined || !Number.isFinite(s)) return { stale: false, reason: 'unknown' }
  if (typeof lock.startedAt === 'number' && Number.isFinite(lock.startedAt)) {
    return Math.abs(s - lock.startedAt) > START_SLACK_MS ? { stale: true, reason: 'pid-reused' } : { stale: false, reason: 'same-process', ownerStartedAt: s }
  }
  // 旧格式：写锁时持锁进程一定已经在跑 ⇒ 启动晚于写锁时间的进程不可能是它
  if (written !== undefined && s > written + START_SLACK_MS) return { stale: true, reason: 'pid-reused' }
  return { stale: false, reason: 'same-process', ownerStartedAt: s }
}

const REASON_TEXT: Record<string, string> = { unreadable: '锁文件读不出来', dead: '持锁进程已经不在了', rebooted: '锁写在这次开机之前', 'pid-reused': '锁里的进程号已经被别的进程用上（启动时间对不上）' }
export const takeoverReasonText = (r: string) => REASON_TEXT[r] ?? r

const fmt = (ms?: number) => (ms === undefined ? '未知' : new Date(ms).toISOString())

function lockedMessage(dir: string, file: string, owner: LockRecord, reason: LockedInfo['reason'], ownerStartedAt?: number): string {
  const who = `进程 ${owner.pid}${ownerStartedAt !== undefined ? `（启动于 ${fmt(ownerStartedAt)}）` : ''}`
  const why = reason === 'unknown' ? '；查不到这个进程的启动时间，没法确认它是不是当初写锁的 DSH，所以没有接管' : ''
  return `dsh-master 没有启动：状态目录 ${dir} 被${who}占着（锁写于 ${owner.at ?? '未知时间'}${owner.host && owner.host !== os.hostname() ? `，写锁的主机是 ${owner.host}` : ''}）${why}。` +
    `如果确认没有别的 DSH 在用这个 DSH_HOME，点看板上的「接管」，或者停掉 DSH 后删掉 ${file}。两个 profile 要同时用 dsh-master，请给每个配单独的 stateDir。`
}

function readLock(file: string): LockRecord | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'))
    const pid = Number(v?.pid)
    return Number.isInteger(pid) && pid > 0 ? { ...v, pid } : null
  } catch { return null }
}

export interface LockOptions { pid?: number; probe?: LockProbe }

/** 取锁；被占用时不抛错，返回占用信息（插件据此进降级模式、把原因说清楚）。 */
export function tryStateLock(dir: string, opts: LockOptions = {}): LockResult {
  const probe = opts.probe ?? systemProbe
  const pid = opts.pid ?? process.pid
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, '.lock')
  const mine: LockRecord = { pid, at: new Date(probe.now()).toISOString(), startedAt: Math.round(probe.selfStartedAt()), bootAt: Math.round(probe.bootAt()), host: probe.host() }
  let takeover: { owner: LockRecord; reason: string } | undefined
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(file, JSON.stringify(mine), { flag: 'wx', mode: 0o600 })
      return { ok: true, release: () => release(file, pid), ...(takeover ? { takeover } : {}) }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      const owner = readLock(file)
      if (!owner) { // 读不出来（写到一半崩了）：和以前一样当陈旧锁接管
        takeover = { owner: { pid: 0 }, reason: 'unreadable' }
        fs.rmSync(file, { force: true })
        continue
      }
      if (owner.pid === pid) return { ok: true, release: () => release(file, pid) } // 同一进程（热替换）重入
      const v = judge(owner, probe)
      if (!v.stale) return { ok: false, locked: { lockFile: file, owner, reason: v.reason, ...(v.ownerStartedAt !== undefined ? { ownerStartedAt: v.ownerStartedAt } : {}), message: lockedMessage(dir, file, owner, v.reason, v.ownerStartedAt) } }
      takeover = { owner, reason: v.reason }
      removeIfSame(file, owner) // 只删判过的那一把（别人刚换上的新锁不动）
    }
  }
  return { ok: false, locked: { lockFile: file, owner: readLock(file), reason: 'unknown', message: `dsh-master 没有启动：无法获取状态目录锁 ${file}（刚接管时被别的进程抢先写了新锁）。` } }
}

/** 兼容旧调用：被占用时抛 StateDirLockedError。 */
export function acquireStateLock(dir: string, pid = process.pid, probe?: LockProbe): () => void {
  const r = tryStateLock(dir, { pid, ...(probe ? { probe } : {}) })
  if (!r.ok) throw new StateDirLockedError(r.locked.message, r.locked)
  return r.release
}

/** 用户在看板上确认「接管」：锁还是当时看到的那一把才删（防止删掉刚换上的别人的锁）。 */
export function forceUnlock(file: string, expected: LockRecord | null): boolean {
  const cur = readLock(file)
  if (expected && (!cur || cur.pid !== expected.pid || cur.at !== expected.at)) return false
  fs.rmSync(file, { force: true })
  return true
}

function removeIfSame(file: string, owner: LockRecord): void {
  const cur = readLock(file)
  if (cur && cur.pid === owner.pid && cur.at === owner.at) fs.rmSync(file, { force: true })
}

function release(file: string, pid: number): void {
  try { if (readLock(file)?.pid === pid) fs.rmSync(file, { force: true }) } catch {}
}

// ---- 真实系统探针 ----

export function pidAlive(pid: number): boolean {
  // EPERM：进程在、只是没权限（别的用户 / 系统进程；Windows 上实测 System、csrss、lsass 都是 EPERM）
  try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' }
}

/** 那个 pid 的启动时刻（毫秒）。只在冲突时调用：macOS 约 3 ms，Windows 约 0.4 秒。查不到 ⇒ undefined。 */
export function processStartedAt(pid: number, platform: NodeJS.Platform = process.platform): number | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  try {
    if (platform === 'linux') {
      // /proc/<pid>/stat 第 22 列：开机后的时钟滴答数；comm（第 2 列）可能带空格和括号 ⇒ 从最后一个「)」之后数（那里是第 3 列）
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      const ticks = Number(fields[19])
      const btime = Number(/^btime (\d+)$/m.exec(fs.readFileSync('/proc/stat', 'utf8'))?.[1])
      let hz = 100
      try { hz = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()) || 100 } catch {}
      const v = btime * 1000 + (ticks * 1000) / hz
      return Number.isFinite(v) ? v : undefined
    }
    if (platform === 'win32') {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],
        { encoding: 'utf8', timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      const v = Date.parse(out)
      return Number.isFinite(v) ? v : undefined
    }
    // macOS 和其他 BSD：ps 的 lstart（本地时间，精确到秒）；LC_ALL=C 固定成英文格式
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000, env: { ...process.env, LC_ALL: 'C', LANG: 'C' }, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    const v = Date.parse(out)
    return out && Number.isFinite(v) ? v : undefined
  } catch { return undefined }
}

export const systemProbe: LockProbe = {
  now: () => Date.now(),
  bootAt: () => Date.now() - os.uptime() * 1000,
  selfStartedAt: () => Date.now() - process.uptime() * 1000,
  host: () => os.hostname(),
  alive: pidAlive,
  startedAt: pid => processStartedAt(pid),
}
