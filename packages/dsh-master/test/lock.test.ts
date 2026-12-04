import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { acquireStateLock, processStartedAt, StateDirLockedError } from '../src/lock.ts'
import { tmpdir } from './helpers.ts'

describe('状态目录锁', () => {
  it('另一个活着的进程占着 → 拒绝启动', () => {
    const dir = tmpdir('lock')
    // G21：锁里现在要记持锁进程的启动时间。以前这里用 acquireStateLock(dir, process.ppid) 伪造，
    // 但那样写进去的 startedAt 是本进程的，和父进程的真实启动时间对不上 —— 新规则会判成「pid 被复用」而接管。
    // 所以手写一条自洽的记录：pid 和 startedAt 都取父进程。
    const at = new Date().toISOString()
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({ pid: process.ppid, at, startedAt: processStartedAt(process.ppid) }))
    expect(() => acquireStateLock(dir)).toThrow(StateDirLockedError)
  })
  it('旧锁的进程已不在 → 接管', () => {
    const dir = tmpdir('lock')
    fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({ pid: 2_147_000_000 }))
    const release = acquireStateLock(dir)
    expect(JSON.parse(fs.readFileSync(path.join(dir, '.lock'), 'utf8')).pid).toBe(process.pid)
    release()
    expect(fs.existsSync(path.join(dir, '.lock'))).toBe(false)
  })
  it('同一进程可重入（插件热替换）', () => {
    const dir = tmpdir('lock')
    acquireStateLock(dir)
    expect(() => acquireStateLock(dir)).not.toThrow()
  })
})
