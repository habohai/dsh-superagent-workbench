# Superagent 工作台 — 验证与集成

[English](verify.en.md) | 中文

返回 [DETAIL 索引](../DETAIL.md)。本文件只覆盖「集成与清理（含集成后验证）」；跨域通识（工具与 skill、数据与状态、权限与安全边界、Host 配置要求、已知限制）见索引页。

### 集成与清理

- **Workspace 串行集成队列**（`src/integration-queue.ts`）：每个 Workspace 根路径一条持久队列，状态在 `$DSH_HOME/data/dsh-superagent-workbench/integration-queue.json`（`{ version: 1, workspaces: { <workspace root>: { requests: [...] } } }`，每个 Workspace 的 `requests` 按提交顺序 FIFO）。每个请求记录 `id`、`kind`（`worktree` | `integrate` | `verify`）、`workspace`、`feature`、`task`、`submitter`（提交它的 Session id）、`status`（`queued` | `running` | `done` | `blocked` | `failed`）、`attempts`、`result`、适用时的 `repos` / `closeout`，以及 `createdAt` / `updatedAt` / `startedAt` / `finishedAt`。写入沿用串行读改写 + 临时文件 + rename（与 run/grant store 相同），并发提交不丢更新。
- 入队范围 = 建 task worktree → 集成 merge → 集成后验证三段：`superagent_task` 的 `create_worktree` / `integrate` 与 run loop 的 worktree 创建、集成（内含集成后验证）、验证重跑与 closeout 都提交队列请求。run loop 提交后不等待：它继续派发其它就绪 Task；当没有 in-flight Worker、只剩队列请求时，run 记录 `status: "waiting-integration"`（`runs.json` 持久化，`progress.pending` 记录待处理的 request id），释放该 feature 的活动租约并返回，grant 保持 `started`。相同的 `(kind, feature, task, repos, closeout)` 请求在 `queued` / `running` 时再次提交会加入现有请求；已完成的 `integrate` 结果再次提交直接返回同一结果（不会二次 merge）；`blocked` / `failed` 的请求不被复用，重试会新建请求。
- 异步唤醒：队列请求进入终态后，Host 按请求的 `submitter` 找到 `waiting-integration` 的 run，给该编排者 Session 发消息（`subagents.sendMessage`，从授权该 run 的 Session（总控）所在的 subagent 树发出，已结束 turn 的编排者会被冷恢复）；消息带上 grantId，编排者据此再调 `superagent_run action start`（同一 grant）继续。`waiting-integration` 期间 grant 不作废，只有 run 到达 `completed` / `stopped` 才在 finalize 时 `revokeRunGrant`。run 记录持久化 `plan` 与 `progress`（累计 summary、attempts、launched、pending 请求、closeout 等），恢复后沿用同一 plan 继续；挂起时 OrchestratorScope 保留；Host 重启时插件挂载从 `run-grants.json` 的持久 grant 重建每个编排者 Session 的 scope（grant 的 `orchestrator` 字段是身份判据，匹配的 run 记录补回委派 `plan`），每次 `agent/created` 冷恢复也在 Worker 工具可见性/策略监听器之前调用 `restoreOrchestratorScope` 重新确认角色，因此恢复后的编排者仍受白名单约束、不会被当成普通 Worker。
- 幂等：应用结果前先从 `progress.pending` 移除已终态的 request，再记录票面/Context/结果；同一段挂起只发一次唤醒（`progress.wokenRequestIds`）；重复唤醒或重复 `superagent_run start` 只继续同一状态机，不再次提交同 key 请求、不重复 merge（队列复用已完成的 `integrate` 结果）也不重复派 Worker（`launched` 与票执行状态）。领域主责没有直连 `start` 路径：所有 start 都来自绑定 grant 的编排者；挂起处由 Host 唤醒编排者继续。
- Host 后台消费者每 Workspace 一个、一次只认领并执行一个请求：`queued -> running` 时 `attempts + 1`，执行完写 `result` 与终态。它不创建也不占用模型 Session：用内部 Workspace 解析 principal（不经领域主责/编排者绑定）调用同一套 Task / worktree / 集成操作。同一队列内请求严格 FIFO 串行，因此不会并发 merge。
- 重启可接：插件加载（`queue.start()`）时把上次遗留的 `running` 请求重置为 `queued`（`attempts` 保留，下一次认领再加 1）并继续消化 `queued`；终态请求留在队列文件里。
- 失败隔离：请求抛出异常记为 `failed`，`result.failure` 写可读的 `name` / `code` / `message` / `details`；`integrate` 返回 `blocked` 的请求记为 `blocked`。消费者写完终态继续下一条请求。`integrate` / `verify` 的 `failed` 请求会还原成原来的错误抛出；`blocked` 的 `TaskIntegrationResult` 原样返回，其票面 `## Executions`（`reference: integration:<task>`）写明可读失败原因并保留现场。`dirty-task-worktree` / `no-new-commits` 等合并前闸门仍按原语义让票停在 `review`。
- Worker 层（单票）：Worker 只跑与本次改动相关的测试加 build/typecheck，并把实际命令与结果写进 Report 的 `verification`；不跑全量。票面 acceptance、委派 plan 或仓库 `testEnvironment` 仍写 `pnpm check` 的旧模板措辞不改变这一点：Task Packet 的 Delivery contract 明确那属于集成后 Host 验证闸门的要求，不是 Worker 要执行的命令；`testEnvironment` 只描述相关测试的环境或命令。全量命令来自插件 Config `verify`，集成后由 Host 在需求 worktree 运行。
- 只集成执行状态为 `review`、最新 Worker Report 为 `done` 且有验证证据的 Task。
- 合并前预检：需求 Worktree 干净、任务分支/worktree 仍存在且属于该 Task、所有变更路径仍在 Task Packet 分配范围内；任何检查失败不合并。
- 合并前硬闸门（只读 Task 全部跳过，失败时保留任务 worktree、任务分支和现场，票停在 `review`）：
  - 每个仓库执行 `git rev-list --count <baseline>..<taskBranch>`；计数为 0 时拒绝，返回稳定错误标识 `no-new-commits`，消息写明仓库、分支和 baseline。这里以提交数为准，不用 diff 非空代替。
  - 检查任务 worktree 的 `git status --porcelain --untracked-files=normal`；非空时拒绝，返回稳定错误标识 `dirty-task-worktree`，列出前若干个脏路径，且先于任何 merge 执行，不产生合并提交。
  - 写 Task 的 `done` Report 必须带至少一个 `commits` SHA；每个 SHA 必须存在于某个任务分支历史中，并落在该仓库的 `baseline..taskBranch` 区间内。缺失或不可验证时该 Report 判为无效 done（按 failed 处理），消息指明缺什么，不进入合并。
- 采用非 fast-forward 的 merge 提交合入需求 Worktree 当前分支；不使用 rebase/cherry-pick/强制覆盖/切换分支。
- 冲突时中止 merge 并保持需求 Worktree clean；多仓库按 repo 集成，任一步失败就停止并报告已集成/未集成仓库，已集成仓库不回滚，任务转 `blocked`。
- 合并后兜底：比较 `<baseline>..<requirement HEAD>` 的变更；完全无变化时返回稳定状态 `verification-failed`，不写 done，任务不转 `done`。
- 集成后验证闸门：插件 Config `verify.repos[<slot>] = { command, timeoutMs }` 按仓库槽位映射。默认 `verify.timing: each`，每张票集成成功后立即对每个集成仓库的需求 worktree 运行该槽位的命令；未配置该槽位则不运行（等价旧行为）。空命令/非正 `timeoutMs` 是非法配置，给出可读失败而不是静默跳过。
- 验证命令以 shell 在需求 worktree 中运行并设硬超时（杀整个进程组）；结束后重新检查 `git status --porcelain --untracked-files=normal` 必须为空、HEAD 不变，否则即使退出码为 0 也算失败（脏路径或 HEAD 变化写进失败摘要）。失败 / 超时 / 命令不存在 / 非法配置：票 `blocked`、run `stopReason: verification-failed`，已合并提交与任务现场保留，**不自动回滚**。
- 验证结果（command、durationMs、exitCode、通过/失败与摘要）写入票 `## Executions` 的新条目，`reference: verification:<task>`；`integrate` 返回的 `verification.repos[]` 与 run 的 `stopMessage` 可按仓库读取失败原因。
- `verify.timing: closeout`：逐票集成只做合并与 done，不逐票验证；所有集成完成后、整体 review 前，run 循环按仓库各运行一次配置命令；失败则把该仓库最后集成的票从 `done` 转 `blocked` 并停止。
- 票面显式 `**Verify:** skip — <理由>` 才跳过该票的集成后验证（理由须写在同一行；缺理由仍照跑），跳过也写入执行记录。只读 Task 不合并需求 worktree，不触发集成后验证。
- 验证失败 blocked 后，下一张由总控签发的 run grant（新授权）先只重跑验证：从 Worker Session log 恢复 Task Packet，不重派 Worker、不再 merge。通过则 `blocked -> done` 并清理任务 worktree/分支；仍失败则继续 blocked 并停止。`TaskOperations.setVerificationState` 是验证闸门专用的 `blocked -> done` / `done -> blocked` 转换，不开放为模型工具动作。
- 重跑通过时，除了写 `verification:<task>` 条目，还会在它之后追加一条 `done` + `reference: integration:<task>` 的执行条目，summary 写明 merge 在更早时候已完成、这一条记录验证重跑通过。整体评审的 `isIntegrated()` 仍只认这种 `integration:<task>` done 条目，判定语义不变；一次就集成+验证通过的路径仍只写一条 `integration:` 条目，closeout 验证重跑这类票面已有该证据的情况不会重复追加。早于此规则、已经由验证重跑放行为 `done` 但缺少该条目的历史票不会自动补齐，需人工在票内 `## Executions` 追加一条同格式的 `done` + `reference: integration:<task>` 记录（其余历史条目保持原样）。
- 成功集成并验证后任务转 `done`，清理干净的任务工作树/分支；有未提交内容或清理失败则保留现场。
- `blocked` / `needs-decision` / `failed` 不做自动清理；不做每题独立 code review；集成流程本身不 git push、不创建 PR、不合并主干（push / PR / 合并到自己的 feat 分支走单独的 `superagent_git` 能力，主干推进一律被拒，见 [仓库与主干](repos.md)）。

### 待决评估：`waiting-integration` 时是否让编排者保持 turn（environment-panel/12）

> 评估记录，**不是已生效的行为**；结论待领域主责与用户确认后写回。

- **现状（A，保持挂起）**：没有在飞 Worker、只剩集成队列请求时，`superagent_run start` 返回 `status: "waiting-integration"`，编排者的 turn 随之结束，DSH 结算并释放它的 active child 名额。队列请求到终态后 Host 发唤醒消息，编排者用同一 grant 再调 `start`。DSH 自带「子智能体」栏的完成态由 Session turn 是否结束推导（`dsh-client-ui-subagent` 的 `subagentActivities`：live session `running` 才是 running，否则 `lastTurnCompleted` 判 done）：挂起时它必然显示「完成」。这个「完成」只说明 turn 结束、不说明 run 完成；run 的真实状态看本插件的「运行」活动分栏（`waiting-integration` → `waiting`，并显示在等的队列请求）及本文语义。DSH 的 activation label 创建时固定、完成态文案由 DSH 推导，插件改不了（见 DETAIL 的已知限制）。
- **用户提议（B，不等 turn 结束）**：让 `superagent_run start` 在 `waiting-integration` 处留在本次调用里等队列请求终态，再在同一次调用里继续循环。`integration-queue.ts` 的 `suspendOrWait` 对 legacy 直连路径已经这样等，B 相当于把编排者路径也改成它。这样 turn 不结束，DSH 子智能体栏显示 running，也省掉一次唤醒消息与冷恢复。
- **B 的代价——active child 名额**：`maxActiveSubagents`（默认 8）是整棵 subagent 树共享的 `ActivationPool`，turn 未结束（没 idle 结算）的编排者一直占 1 个名额，挂起才是 0。`waiting-integration` 不是罕见状态：每次建 task worktree、每次 integrate/verify 都会进入它，所以 B 下每个 run 几乎整个生命周期都占着编排者名额。2026-12-19 同时 5 个 run 已经撞到 8 的 `subagent limit reached`；B 下 5 个等待中的编排者就占 5，只剩 3 给所有 run 的 Worker（`worker.maxConcurrent` 默认 3、`worker.globalMaxConcurrent` 默认 6 都兑现不了）；等待的 run 数到 8 就没有 Worker 名额。而且 `resolveRunCapacity` 只在每次 `start` 入口按 `min(config, limit, limit - running)` 采样一次：A 每次唤醒都会重采，B 的一次长调用会一直沿用开场时的上限；入口 `maxConcurrent === 0` 时循环直接以 `capacity-exhausted` 停住（`run-lifecycle.ts`）。名额满时新建 / 冷恢复直接 `ACTIVATION_LIMIT_REACHED`，不会排队。
- **B 的代价——超时**：`superagent_run` 没有声明 `timeoutMs`，`dsh-tool-call-timeout-policy` 不给未声明限额的工具设超时；DSH 也没有 agent-loop / turn 的总超时（LLM 超时按请求计，工具执行期间不在请求上）。阻塞时长因此没有系统上限，只能等串行队列走完（验证本身有硬超时）。要设上限就变成候选 C。
- **B 的代价——取消 / 停止**：阻塞等待用 `exec.signal`；turn 被取消（abort）时 `waitQueueRequest` 抛错会落入 run loop 的 catch，记为 `run-failed` → finalize `stopped` 并撤销 grant——B 必须把「abort 后回到可恢复的挂起态」单独处理。另外 `activeRuns` 在挂起时已删除，现在挂起态下 `superagent_run stop` 报「没有活跃 run」；B 下 run 仍 active、stop 能生效，但 soft / hard stop 不会唤醒阻塞中的等待，需要把 stop 信号并进等待。
- **B 的代价——唤醒与幂等**：`wakeSuspendedRun` 在队列终态且 record 仍为 `waiting-integration` 时 `sendMessage`。对 running 的编排者这是 `steer`：消息进 `inbox.nextStep`，在这次 tool call 返回后的下一步才注入——正好是一条已经过时的「仍在挂起，请再调 start」指示，甚至可能在 run 已终态、grant 已撤销后诱导一次多余的 start。若改把持久状态写成 `running`：活动分栏的 waiting 展示（`run-activity.ts` 只认 `waiting-integration`）会消失，且 `runStart` 的恢复判定只认 `waiting-integration` / `waiting-review`，Host 重启后无法用同一 grant 恢复。B 需要在内存里标记「本进程内有阻塞等待者」以抑制过期唤醒，同时保留 Host 重启 / 等待被打断后的唤醒路径，不能破坏「一次挂起只发一次唤醒」（`progress.wokenRequestIds`）。
- **B 的代价——Host 重启**：阻塞等待只存在于进程内，重启即消失；record 仍是 `waiting-integration`。`queue.start()` 只把 `running` 排回 `queued` 并继续消化，对重启前已终态但 wake 没送出（或按 B 被抑制）的请求不会补发通知（`onTerminal` 是进程内的）。今天的 A 也有「终态之后、wake 送达之前重启」的窗口；B 把窗口扩大为「没发过 wake 就丢失」。选 B 还要补启动恢复（例如挂载时扫 `waiting-integration` 的 run，对照 `progress.pending`，没有未决请求就补发唤醒）。
- **B 的代价——文档与测试**：`async-integration-wakeup`、run-activity、feature-state 的 waiting 语义和这些文档都建立在「挂起会返回」上；B 要新增不挂起等待路径及超时 / 取消 / 重启 / 唤醒抑制的测试。
- **折中（C，有限等待 N 秒再挂起）**：覆盖队列很快完成的情形（用户观感多半来自这里），但每个等待仍最多占 N 秒名额，并且同样需要「等待被打断 / 超时后回到挂起」的新状态机与 N 的实测依据。
- **其它（D，label / 文案）**：subagent label 创建时固定、完成态文案改不了；静态 label 提示不是状态，不解决根因。
- **评估建议（待用户确认）**：保持 **A**。run 的真实状态以活动分栏为准，DSH 子智能体栏的「完成」只是 turn 结束（DETAIL 的已知限制已写明）。B 会长期占用 DSH active child 名额、压低并行度，并要新增取消 / 停止 / 重启恢复 / 唤醒抑制语义，收益只是一个 DSH 自带分栏的显示，不建议无限阻塞。若必须消除观感，先考虑 C（实测等待分布后定 N，例如 10–30 秒）或在名额宽裕时启用。
- **待用户回答**：接受 A（保持挂起，按活动分栏与文档看 run 状态），还是选 C（有限等待 N 秒；需给出 N 与名额预算），或明确接受 B 的容量与恢复代价？
