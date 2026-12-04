/**
 * 0.2.12：记忆不再每轮进系统提示（那段每轮重算，写一条 devlog 就让整段前缀缓存作废）。
 * 入口没有单测能跑到，这里读源码钉住这次的接线：
 * ① 系统提示里只剩守则，residentSummary / aliasTable 只在 mode:'live' 时才拼；
 * ② 开张快照 + 每轮增量走 withMemoryBriefing，追加在这一步消息末尾。
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'

const SRC = (f: string) => fs.readFileSync(path.join(import.meta.dirname, '../src', f), 'utf8')
const code = (s: string) => s.split('\n').map(l => l.replace(/\/\/.*$/, '')).join('\n')

describe('0.2.12 缓存友好：记忆摘要不进系统提示', () => {
  it('residentSummary / aliasTable 都受 residentMode 门控（只有 live 才拼进守则）', () => {
    const c = code(SRC('index.ts'))
    expect(c).toMatch(/residentMode === 'live' \? u\.mem\.residentSummary\(residentOpts\) : ''/)
    expect(c).toMatch(/residentMode === 'live' \? u\.core\.aliasTable\(\) : ''/)
  })

  it('守则段里不再无条件调用 residentSummary', () => {
    const c = code(SRC('index.ts'))
    expect(c).not.toMatch(/lastGood = \[[^\n]*u\.mem\.residentSummary\(residentOpts\)[^\n]*\]\.filter/)
  })

  it('每步开始前调用简报（开张快照 / 增量），并且是追加在末尾', () => {
    const c = code(SRC('index.ts'))
    expect(c).toMatch(/const briefed = withMemoryBriefing\(msgs, agent\.id, u\)/)
    expect(c).toMatch(/msgs = briefed; decision = \{ \.\.\.decision, messages: msgs \}/)
    expect(c).toMatch(/briefNotice\(`\$\{SNAPSHOT_HEAD\}/)
    expect(c).toMatch(/briefNotice\(`\$\{DELTA_HEAD\}/)
  })

  it('快照只发一次、之后只发增量；deltaSummary 用游标', () => {
    const c = code(SRC('index.ts'))
    expect(c).toMatch(/if \(st === undefined\)/)
    expect(c).toMatch(/briefing\.set\(agentId, \{ snapshot: true, sinceMs: u\.mem\.latestDevlogMs\(\)/)
    expect(c).toMatch(/const delta = u\.mem\.deltaSummary\(st\.sinceMs\)/)
  })

  it('失败兜底不再追加会漂移字节的「可能已过期」尾句', () => {
    const c = code(SRC('index.ts'))
    expect(c).not.toMatch(/以上守则可能已过期/)
    expect(c).toMatch(/if \(lastGood\) return lastGood\n/)
  })
})

describe('0.2.12 缓存友好：叫法表同状态给同一份字节', () => {
  it('渲染走 aliasRows（稳定排序）+ aliasSignature（内容变才重算）', () => {
    const c = code(SRC('core.ts'))
    expect(c).toMatch(/const rows = this\.aliasRows\(\)/)
    expect(c).toMatch(/const sig = this\.aliasSignature\(\)/)
    expect(c).toMatch(/if \(this\.aliasCache !== null && this\.aliasCache\.sig === sig\) return this\.aliasCache\.text/)
    expect(c).toMatch(/\.sort\(\(x, y\) => \(x\.t\.id < y\.t\.id \? -1 : x\.t\.id > y\.t\.id \? 1 : 0\)\)/)
  })
})
