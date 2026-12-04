# Changelog

Earlier versions (0.1.0 – 0.2.3): see the notes on each [GitHub Release](https://github.com/ZhuFrank/dsh-master-plugin/releases).

## 0.2.15

把上游 0.2.5（`b78f4de`，我们 PR #2 的评审版）里剩下的模型闭环整块接过来。上一版只拿了「校验与顺序」这几条，
这版补上「换模型」和「看板上自己换」。

### Added
- **`master_set_model`**：给已有成员换模型。成员正在跑时下一步就换（这一轮剩下的步骤也用新模型），
  提示缓存会掉一次，工具会说明；只改这一个会话，不动你的全局默认模型。
- **授权清单两种来源**：插件配置 `memberModels.allowed`（`[{provider, model, note?}]`，`note` 给总管看，
  比如「贵，只给验收用」）写了就只用它；不写就用 DSH「设置 → 子智能体 → 模型选择」——先读服务
  `subagentModelSelection.current()`，读不到再退回读设置表。都没有 ⇒ 总管不能挑，成员都用 DSH 默认模型。
- **`master_models` 带来源和可用性**：返回 `{ source, models }`，每条带目录里的显示名、配置里的备注、
  `available`（宿主目录里现在有没有：提供方删了 / key 失效就是 false）；清单空时给一句 `hint` 指路。
- **看板「会话」能换模型**：会话卡片多一行「模型：…」，显示宿主里**实际**用的模型（你在会话里手动换过也准；
  会话没加载就显示上次指定的并注明）；下拉列宿主目录里现在能用的全部模型、授权清单里的排前面，
  你的选择不受清单限制。新增 `GET /api/dsh-master/models` 与 `set-model` 看板动作。
- 每次换模型都记 `session/model` 事件（谁、从哪个到哪个、是派活 / 工具 / 看板改的）。

### Changed
- **选之间先核宿主目录**：模型必须在宿主目录里现在能用（只认可路由的提供方），否则当场拒，
  不会等成员下一个请求才失败。
- 花名册（`master_sessions` / 看板）里的 `model` 从 `{ provider, model }` 对象改成 `provider/model` 字符串，
  并多一个 `modelLive`（false = 会话没加载，显示的是上次指定的）。`sessions()` 同此。

### Notes
- 上游那份 `e2e/g19-model.e2e.test.ts`（三版本矩阵 + 宿主真值三证据）没有一起接：它要按 DSH 版本切 PATH、
  还要真的勾选子智能体模型，代价比收益大。等价覆盖放在 `test/model-choice.test.ts`、`test/panel.test.ts`（G20 块）
  与 `dsh-port-model` 的调用顺序断言里。

## 0.2.14

接着接上游 0.2.5 的评审补丁（`b78f4de`）：这些是 PR #2 合入时被挑出来的问题，我们这条线一条都没吃到。
下面五条都是「单测全绿、真机上才露」或者纯粹说错话的地方。

### Fixed
- **工具输出过一遍 JSON**（`toolOutput`）：宿主要求「无损 JSON」，对象里带 `undefined` 的字段会被拒
  （`INVALID_TOOL_OUTPUT: value is not lossless JSON`）。`master_models` 在 0.2.1-rc.5 / 0.2.2-rc.4 / 0.2.2-rc.5
  上全挂在这——模型没有 description 时就带个 `undefined`。现在统一在出口处去掉 `undefined`、数组里的变 `null`，
  覆盖所有工具，不是只补一个。`toEqual` 放过 `undefined` 属性，所以新用例用 `toStrictEqual`。
- **建会话时先落权限、再选模型**：0.2.1 没有 `agent.model`，选模型会抛；原来顺序反了会让成员
  「既没模型、沙箱预设也丢了」。现在 presets → approval → model。
- **`master_spawn` 带 model 时先校验再动手**：宿主不支持单会话选模型（0.2.1）、清单外的模型、
  只写模型名但清单里两个 provider 同名——这三种都在建任何东西之前拒，不再留下「花名册记了模型、
  成员实际跑默认模型、事件也写了」的半成品。同名歧义也不再静默取第一个，要求写 `provider/model`。
- **巡检不再对同一件事叫两次**：任务上还挂着没答的「等你定」时，总管是在等你拍板，不是忘了验收，
  这时不报「就绪等验收太久」（答完立刻恢复；「等你定」本身照旧报）。

### Changed
- **`sessionModel` 不再改你的全局默认模型**（DSH 0.2.2 起）：改走 `agent.model.select`，只影响那个会话。
  0.2.1 没有这个能力，仍走 `selectModel`（会顺带改默认，README 已知问题里写明）。
- 文案更正：不写 `model` 时成员用的是 **DSH 的默认模型**，不是「跟随总管现在用的那个」；守则里也补了
  「默认就用默认模型，只有活明显需要时才挑」。
- 报错指引不再让人去配一个不存在的配置键（原来是 `modelCatalog`），改成真实的两个位置：
  设置 → 子智能体 → 模型选择，或插件配置 `memberModels.allowed`。

## 0.2.13

接了上游 `fb33f9a` + `5cb499b`（0.2.6，对应公开库 [issue #1](https://github.com/ZhuFrank/dsh-master-plugin/issues/1)）。
我们这条线的 `lock.ts` 和上游修复前逐字节相同，所以那个「崩一次就永久起不来」的锁死在我们这里一样成立。

### Fixed
- **崩溃 / 强杀 / 断电之后不会再被一个复用来的 pid 永久挡住**：旧锁只问「这个 pid 还活着吗」，
  于是 DSH 没走正常停机时留在盘上的 `.lock`，只要那个号码被任何进程（Windows 上还常是杀不掉的系统进程）
  用上，`apply()` 就在取锁那一步抛错 —— 后面的单元表、看板路由、工具注册全不执行：`master_*` 全成了
  unknown tool，看板不出现，原因只有宿主日志里一行。
  现在锁里多记持锁进程的启动时刻和开机时刻，冲突时核「占着这个 pid 的是不是当初写锁的那个进程」：
  进程已死 / 锁写在本次开机之前（60 秒宽限，不必起子进程）/ 启动时间对不上 ⇒ 判陈旧并接管；
  查不到启动时间 ⇒ **不接管**（宁可锁住，也不让两个宿主同写一个库）；0.2.4 / 0.2.5 写的旧锁按
  「启动晚于写锁时间的进程不可能是持锁者」判，**升级后不用手删 `.lock`**。接管记 `state/lock-takeover` 事件。
- 删锁改成 CAS：只删刚才判过的那一把（`pid + at` 都一致），不会删掉别的 DSH 刚写上的新锁。

### Changed
- **状态目录真被占着时，插件不再静默消失，而是降级启动把原因说清楚**：看板 GET 接口一律 503 +
  `code: state-locked`（带锁文件、持锁 pid、启动时刻、判定原因），总管会话照样挂上 `master_*`，
  调用时回同一段说明（不再是 unknown tool），看板横幅上给一个要二次确认的「接管」按钮
  —— 只删它展示给你的那把锁，然后让宿主按当前配置重新加载插件。入口页同样拦下，不再把人带进死胡同。

### Notes
- 降级模式的两张清单（面板 GET 路由、总管工具名）按我们自己这条线重算：我们没有 `/api/dsh-master/models`
  和 `master_set_model`（模型清单走 `master_models` 工具）。`g21-lock.test` 会核对两张清单和真实注册对得上，
  以后加路由忘了在降级模式里补 503 会直接红。
- 测试：`test/g21-lock.test.ts`（陈旧判定 10 条规则 + 真进程 4 条 + 降级模式 4 条 + 清单对齐 2 条）、
  `e2e/g21-lock.e2e.test.ts`（真机：强杀后自动接管；真被占着时 503 / 横幅 / 点接管 / 宿主就地重载）。
- Windows 上的测试沙盒：`spawn` 带 shell 时 `child.kill` 只杀 `cmd.exe`，node 会留下来占端口、
  下一个 `start()` 起不来却被上一个宿主答成「就绪」。`stop()` 现在整棵进程树一起杀（`taskkill /T /F`）。

## 0.2.12

缓存修复：记忆不再每轮写进系统提示。此前 `dsh-master-role` 这一个 section 把「守则 + 最近 15 条 devlog +
高频 tag + 记忆索引 + 叫法表」现拼，`text()` 每轮重算 —— 写一条 devlog 就把系统提示整段换掉，整份上下文
（实测 30–70 万 token）的前缀缓存全部作废。实测三天 886 次「整段重付」里 40% 由它引起。

### Changed
- 系统提示只留守则，**记忆摘要改为「会话开张快照一次 + 每轮把新增条目追加到对话末尾」**：前缀一个字节都不动，
  缓存照常命中。新增条目为空的那一轮不插消息。
- `resident.mode`：`frozen`（默认，上面这套）或 `live`（旧行为，排查用）。`resident.briefing: false` 只发快照不发增量。
- `resident.recent / tags / maxChars`：摘要呈现量，默认不变（15 / 15 / 6000）。
- `aliasTable()` 行按任务编号稳定排序并按「未结任务 + 叫法」签名缓存：同状态给同一份字节。
- 读库失败时直接返回上次成功的守则，不再追加「以上守则可能已过期」尾句（那句话每失败一次就改一次系统提示）。
- `devlog_recall` 新增可选 `limit`（不传 = 与以前一致），截断时补一行说明还剩几条。

### Fixed（端到端在 Windows 上能跑）
- 测试沙盒的 `node_modules` 链接改用 junction（Windows 普通 symlink 要开发者模式/管理员）。
- 沙盒启动 `dsh` 在 Windows 上带 `shell`（npm 只给 `.cmd` 垫片，不加 shell 起不来）。
- 无头 Chrome 路径按平台查找，支持 `CHROME_BIN` 覆盖；找不到时明确报缺什么。
- 清理钩子对「子进程退出后文件仍被占用」重试，不再把通过的套件标成失败。
- `g3-memory`：按平台选 shell（`pwsh`/`bash`）、CRLF 内容比较、e2e 根目录建议用短路径
  （调试接口回读事件有长度截断，路径太长会把断言要看的后段截掉）。

### Docs
- `docs/记忆与缓存布局方案.md`：实测数据、根因、四层结构（静态守则 / 冻结快照 / 增量简报 / 按需检索）、
  改动清单与验收方法。

## 0.2.11

### Changed
- Group headers now really stick to the top of the list (0.2.10 shipped the claim without the `position: sticky`).
- Row actions are fully hidden (`opacity: 0`) until the row is hovered, focused or the device has no hover — touch and
  keyboard keep them visible.
- The unenrolled list renders one line per session: id and status share the row and each truncates on its own; the box
  is 150 px tall and scrolls.

### Docs
- `docs/开发-热更.md`: a rebuilt `lib/client.js` reaches the open page by itself — the host stats plugin files every
  500 ms and hot-swaps the module over SSE. Do **not** press `Ctrl+R`: the desktop shell replays the boot snapshot and
  drops back to the bundle that existed when the app started.

## 0.2.10

### Changed
- Member chips show the member id and the task ids only; busy / idle / not-loaded moved into a coloured dot and the
  tooltip, instead of repeating「未加载·没活」on every chip.
- Row actions (`☆` / 收起 / 归档 / 叫法) and the focus star are invisible until the row is hovered, focused or the
  device is touch.
- Group headers stick to the top of the list while scrolling.

## 0.2.9

Our own release. Second pass on the board, now aimed at the three things that still made the panel feel crowded.

### Changed
- **The toolbar is three controls plus `⋯`.** `＋ 新任务` / `只看等我` / `近 7 天` stay visible; `暂停总管` / `已归档` / `已收起` / `会话` / `通知` moved into a `⋯ 更多` disclosure. The buttons stay mounted and only lose their layout slot, so every selector and label the e2e suite uses still resolves.
- **Member chips are one scrolling line.** They no longer wrap into three rows of `项目.xxx 未加载·没活`.
- **The unenrolled list is bounded.** 180 px tall, one compact mono line per session, scrolls inside itself instead of pushing the task list off screen.

## 0.2.8

Our own release.

### Changed
- **The right-hand board reads quieter.** Same information, fewer competing elements:
  - Task rows now carry a state colour bar (in progress / waiting / blocked / done) plus a soft-tinted state pill
    instead of a solid badge, so a row can be classified before reading it.
  - Completed rows are desaturated and their title drops to normal weight; group labels are small caps-style.
  - Counters in the status bar became pills; member chips shrank to dim single-line chips and only light up when busy.
  - Row actions (`☆` / 收起 / 叫法) fade to 55% until the row is hovered or focused.
  - The unenrolled-session list renders as small muted mono lines instead of full-width rows.
  - Primary action is blue again (the old green `＋ 新任务` fought with the status colours).
- **Contract kept:** every `data-testid`, button label and DOM class the e2e suite clicks stays exactly as it was —
  this is a CSS/typography layer plus a `data-tone` attribute on rows, not a restructure.

## 0.2.7

Our own release (upstream is stalled at 0.2.4; 0.2.5–0.2.7 live on our fork until PR #2 lands).

### Added
- **Permission is now two dimensions.** The sandbox is one knob (`projectMemberPreset`), the approval behaviour is
  another (`projectMemberApproval`: `ask` / `never`). `workspace-write` + `never` is "confined but quiet": members write
  inside the project root and out-of-root writes fail immediately instead of stopping for a click. Order matters —
  `permissionPresets.set` writes sandbox *and* approval from the named preset, so the approval policy is applied right
  after it; otherwise the preset overwrites it back to `ask`. Existing sessions get both re-applied when they wake up,
  so a config change needs no session rebuild.
- **A handoff contract.** `master_dispatch` with `reuse: true` now requires a `handoff` object — `files`, `reached`,
  `output`, `next` (plus optional `pitfalls`). A missing field refuses the dispatch and names the field. The contract is
  rendered at the top of the dispatch text and stored as a `task/handoff` event. Idea borrowed from
  `rezon-aki/dsh-context-relay`.
- **Claims carry a version.** Every claim write bumps `claims-version`; `master_dispatch` accepts `claims_version` and
  refuses when it has moved ("someone changed the claims meanwhile — read again"), and re-checks overlaps inside the
  write transaction. `master_sessions` returns `claimVersion`. Compare-and-set style, borrowed from
  `Contexera/dsh-agent-team`.

### Fixed
- `docs/上游同步.md`: how we track the upstream repository, what we accept, and what we deliberately keep different.

## 0.2.6

### Changed
- **Members no longer stop for an approval on every session.** The member permission preset now defaults to
  `danger-full-access` (`projectMemberPreset`). Members write files and run commands without the host asking the user
  each time; the state-folder / credential guard still refuses `$DSH_HOME/logs`, `.credentials.yaml`, `.env` and the
  plugin state directories for every session, master included. Set `projectMemberPreset: workspace-write` to go back to
  the narrow preset.
- The configured preset is applied to **existing** member sessions when they are next woken (`applyPreset`), so changing
  the config does not require respawning members. The member/master handbooks now describe the preset that is actually
  in force instead of always claiming "workspace in-project edits only".

### Added
- **One member, one task.** `master_dispatch` refuses to hand a *heavy* task to a member that already delivered one, and
  refuses any dispatch to a session that has been compacted twice or has taken ten dispatches. The error names the
  delivered tasks and tells the master to `master_spawn` a successor (e.g. `dev-t006`) with a handoff brief. `reuse: true`
  forces the old behaviour.
- Compactions are recorded per session (`session/compacted`), and patrol reports a member whose session has been
  compacted while it still has work in flight, so the master rotates instead of stacking tasks into a long context.

## 0.2.5

### Added
- **The master picks a model per member.** `master_spawn` takes an optional `model` (`provider/model`), and the new
  `master_models` tool lists what the master may choose from — the models you authorised under
  **Settings → Subagent → model selection** (`subagent-model-selection-settings`). The master is told to match the model
  to the work, so members no longer all run on one model. A model outside the authorised list is refused and the allowed
  ones are named. Without `model` a member keeps the master's model.
  The selection is applied per session with `agent.model.select()`. `sessionController.selectModel()` is *not* used on
  purpose: it also stores the choice as the **global** default model (`agentDefaultModel.saveSelection`), which would
  change your default every time the master spawned a member.
  The authorised list is read live from the host, so edits on the Plugins page take effect without a restart.

### Fixed
- **A member's report no longer walks a task's gate backwards.** `master_report` wrote the gate named in the report into
  the task row, so a member that reported an *older* gate (finishing the previous one, reporting the wrong one) moved
  the task back to it. The board then showed the wrong current gate, and the next `master_review` recorded its verdict
  against the wrong gate. Only `master_dispatch` and `master_review` move the gate now; a report still records the gate it
  mentions in the event and the task spec.
- **Patrol reports a member waiting for a review that never comes.** Patrol looked for members that stopped reporting,
  so a member that reported "ready" and then waited was never seen — the task sat in `待验收` with no review and patrol
  stayed silent (one task collected 39 "ready" reports and 0 reviews). Patrol now also reports a task that has been
  waiting for a review for `patrol.reviewStallMs` (default 45 minutes). Setting it to `0` turns this off.

### Changed
- **The state-folder guard no longer refuses read-only commands because of an unrelated folder of the same name.** The
  guard matched a path *segment* named like the state folder, so `node_modules\dsh-master` (the plugin itself),
  `/api/dsh-master/...` (an HTTP route) and `packages\dsh-master` (a source tree) were treated as the state folder. It now
  only matches the parent folder name together with the target name, or a path assembled at run time. Writing into the
  state folder, and paths built from variables, are still refused.

### Unchanged
- No database migration.
- The member's own subagents still cannot pick a model on their own — that is the host's `subagent-model-selection`
  setting, not this plugin's.

---

# 更新记录

更早的版本（0.1.0 – 0.2.3）：见各个 [GitHub Release](https://github.com/ZhuFrank/dsh-master-plugin/releases) 的说明。

## 0.2.5

### 新增
- **总管给每个成员挑模型。** `master_spawn` 多了一个可选参数 `model`（`provider/model`），新增 `master_models` 工具列出
  总管可以挑的模型 —— 就是你在 **设置 → 子智能体 → 模型选择**（`subagent-model-selection-settings`）里授权的那些。
  守则里也写了要按活的大小挑，成员不再全用同一个模型。挑清单外的会被拒并列出可选的；不写 `model` 就跟随总管。
  选模型用的是 `agent.model.select()`，**故意不用** `sessionController.selectModel()`：后者还会把这次选择存成
  **全局默认模型**（`agentDefaultModel.saveSelection`），总管每派一个成员就会改掉你的默认模型。
  授权清单是每次实时读宿主的，在插件页改完不用重启就生效。

### 修好
- **成员回报不会再把任务的闸门拉回去。** `master_report` 会把回报里写的闸门写进任务行，成员回报旧闸门（补做上一闸、
  报错了）任务就退回去了：看板显示的当前闸门是错的，下一次 `master_review` 也会把验收记到错的闸门上。现在只有
  `master_dispatch` 和 `master_review` 推进闸门；回报里提到的闸门照样记进事件和任务书。
- **巡检会报「成员等验收等了很久没人管」。** 以前巡检只看「多久没回报」，成员报完就绪然后等着的情况反而不算停滞，
  任务一直卡在「待验收」而巡检全程不吭声（实测有一件任务收了 39 次「就绪」、0 次验收）。现在多了一项：任务等验收超过
  `patrol.reviewStallMs`（默认 45 分钟）就报出来。设成 `0` 可以关掉。

### 改动
- **守卫不再因为「同名的别的目录」拦下只读命令。** 以前守卫按路径段名匹配，同名的 `node_modules\dsh-master`（插件自己）、
  `/api/dsh-master/...`（HTTP 路由）、`packages\dsh-master`（源码树）都被当成了状态目录。现在只认「上级目录名 + 目标名」
  这一对，或者运行时拼出来的路径。往状态目录里写、变量拼出来的路径，照旧拦。

### 没变的
- 不用迁移数据库。
- 成员自己开的子代理仍然不能自己挑模型 —— 那是宿主的 `subagent-model-selection` 设置，不是这个插件管的事。

---

## 0.2.4

### Security
- **No session can read DSH's credential files any more.** `$DSH_HOME/.credentials.yaml` holds your model API keys and the
  signing key of the web login cookie (with it, a session could sign its own login cookie and call the DSH API). Up to
  0.2.3 any session could read it — members, masters, subagents and ordinary sessions — because the guard only protected
  `$DSH_HOME/logs`. Now `$DSH_HOME/.credentials.yaml`, `$DSH_HOME/.env` and `$DSH_HOME/liveshare/` are refused for every
  session, the master included (it never needs a key). Covered: the `read` / `grep` tools and other tools' path
  arguments, bash and PowerShell (absolute paths, `$DSH_HOME` / `$env:DSH_HOME` / `~`, `cd` or `workdir` followed by a
  relative path, wildcards, `Join-Path`, `.NET` reads, `cmd /c type`, `python -c "open(…)"`), recursive reads or copies of
  `$DSH_HOME` itself (`grep -r`, `rg`, `tar`, `cp -r`, `find -exec`, `Select-String`, `Compress-Archive` …), and
  `heavy_run`. Subagents opened by a member go through the same guard. Writes are refused too.
- New setting `credentialPaths` adds more files or folders to that list (for example if you moved the credentials file).
- The guard is a speed bump, not isolation; what it cannot see is listed under *Known issues* in the README.

### Unchanged
- `$DSH_HOME/logs` is still readable by the master only (`secretPaths`).
- No database migration. Works with DSH 0.2.1 and 0.2.2.

---

# 更新记录

更早的版本（0.1.0 – 0.2.3）：见各个 [GitHub Release](https://github.com/ZhuFrank/dsh-master-plugin/releases) 的说明。

## 0.2.4

### 安全
- **任何会话都读不到 DSH 的凭据文件了。** `$DSH_HOME/.credentials.yaml` 里存着模型 API key 和网页登录 cookie 的签名密钥（拿到它就能自己签出登录 cookie、直接调 DSH 接口）。0.2.3 及以前守卫只管 `$DSH_HOME/logs`，成员、总管、子代理、普通会话都能读这个文件。现在 `$DSH_HOME/.credentials.yaml`、`$DSH_HOME/.env`、`$DSH_HOME/liveshare/` 对所有会话都拦，总管也不例外（它用不着 key）。覆盖：`read` / `grep` 工具和其他工具的路径参数；bash 和 PowerShell（绝对路径、`$DSH_HOME` / `$env:DSH_HOME` / `~`、先 `cd` 或用 `workdir` 再写相对路径、通配符、`Join-Path`、.NET 读法、`cmd /c type`、`python -c "open(…)"`）；对 `$DSH_HOME` 本身的递归读或复制（`grep -r`、`rg`、`tar`、`cp -r`、`find -exec`、`Select-String`、`Compress-Archive` 等）；`heavy_run`。成员开的子代理走同一个守卫。写也一样拦。
- 新配置 `credentialPaths`：往名单里再加文件或目录（比如改过凭据文件的位置）。
- 守卫只是减速带，不是隔离；看不出来的写法列在 README 的「已知问题」里。

### 没变的
- `$DSH_HOME/logs` 仍然只有总管能读（`secretPaths`）。
- 不用迁移数据库。支持 DSH 0.2.1 和 0.2.2。
