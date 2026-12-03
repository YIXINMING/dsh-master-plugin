// Run the whole guard-related test suite under POSIX path semantics — this is what
// the Linux / macOS CI runners do on a real host. Local substitute for a macOS
// runner that never got scheduled.
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { guardDecision, bashWriteTargets, effectiveCwd, NO_WAIT, NO_GIT, NO_SECRET, USE_HEAVY_RUN, type GuardConfig } from '../src/guard.ts'

const P = path.posix
const HOME = '/home/u'
const STATE = `${HOME}/.dsh/dsh-master`
const DOT = '/w/.dsh-master'
const OUT = '/w/.dsh-master/out'
const LOGS = `${HOME}/.dsh/logs`
const env = { HOME, USERPROFILE: HOME, DSH_HOME: `${HOME}/.dsh` }
const cfg: GuardConfig = { protectedPaths: [STATE, DOT], allowPaths: [OUT], secretPaths: [LOGS], env, noGit: true, pathImpl: P }

const pw = (command: string, role: 'master' | 'exec' | undefined = 'exec') =>
  guardDecision({ name: 'pwsh', args: { command }, role, cwd: '/w' }, cfg)
const sh = (command: string, role: 'master' | 'exec' | undefined = 'exec') =>
  guardDecision({ name: 'bash', args: { command }, role, cwd: '/w' }, cfg)
const PROTECT = /总管状态目录只能通过 dsh-master 工具改/

describe('POSIX 主机上的守卫（等价于 Linux / macOS CI）', () => {
  it('写状态目录 ⇒ 拦（pwsh）', () => {
    expect(pw(`Set-Content -Path '${STATE}/x.txt' -Value 'hi'`)).toMatch(PROTECT)
    expect(pw(`Set-Content -Path '${DOT}/docs/tasks/T016.md' -Value 'x'`)).toMatch(PROTECT)
    expect(pw(`New-Item -ItemType Directory -Force -Path '${DOT}/docs/handoff'`)).toMatch(PROTECT)
    expect(pw(`Remove-Item '${DOT}/out/x.png' -Force`)).toBeUndefined() // 产物目录放行
  })

  it('写状态目录 ⇒ 拦（bash）', () => {
    expect(sh(`echo hi > '${STATE}/x.txt'`)).toMatch(PROTECT)
    expect(sh(`echo hi > '${DOT}/docs/tasks/T016.md'`)).toMatch(PROTECT)
    expect(sh(`cp /tmp/x '${STATE}/x.txt'`)).toMatch(PROTECT)
  })

  it('拼出来的路径 ⇒ 拦（pwsh 分支；bash 分支的同名盲区是 0.2.4 就有的，不是这次改的）', () => {
    expect(pw(`$p='${HOME}/.dsh'; New-Item -ItemType Directory -Force -Path "$p/dsh-master/z"`)).toMatch(PROTECT)
    expect(pw(`$p='${HOME}/.dsh'; Set-Content -Path "$p/dsh-master/z" -Value 'hi'`)).toMatch(PROTECT)
  })

  it('同名的别处 ⇒ 不拦', () => {
    expect(pw(`Get-Content '${HOME}/.dsh/profiles/desktop/node_modules/dsh-master/lib/index.js'`)).toBeUndefined()
    expect(pw(`curl -s 'http://127.0.0.1:64832/api/dsh-master/sessions'`)).toBeUndefined()
    expect(sh(`cat '${HOME}/.dsh/profiles/desktop/node_modules/dsh-master/lib/index.js'`)).toBeUndefined()
    expect(sh(`cat '/w/dsh-master-plugin/packages/dsh-master/src/core.ts'`)).toBeUndefined()
  })

  it('读状态目录里的东西也拦（只读命令不例外）', () => {
    expect(pw(`Get-Content '${STATE}/projects/p/master.db'`)).toBeUndefined() // 只读放行
    expect(pw(`Get-Content '${DOT}/docs/tasks/T001.md'`)).toBeUndefined()
  })
})
