import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { acquireStateLock, StateDirLockedError, processStartedAt } from '../src/lock.ts'
import { tmpdir } from './helpers.ts'

describe('状态目录锁', () => {
  it('另一个活着的进程占着 → 拒绝启动', () => {
    const dir = tmpdir('lock')
    // G21：锁里要记持锁进程自己的启动时间（以前用 acquireStateLock(dir, ppid) 冒充，记的却是本进程的启动时间，新规则会判成陈旧）
    fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({ pid: process.ppid, at: new Date().toISOString(), startedAt: processStartedAt(process.ppid) }))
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
