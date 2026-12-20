# Superagent 工作台 — 验证与集成

[English](verify.en.md) | 中文

返回 [DETAIL 索引](../DETAIL.md)。本文件只覆盖「集成与清理（含集成后验证）」；跨域通识（工具与 skill、数据与状态、权限与安全边界、Host 配置要求、已知限制）见索引页。

### 集成与清理

- **Workspace 串行集成队列**（`src/integration-queue.ts`）：每个 Workspace 根路径一条持久队列，状态在 `$DSH_HOME/data/dsh-superagent-workbench/integration-queue.json`（`{ version: 1, workspaces: { <workspace root>: { requests: [...] } } }`，每个 Workspace 的 `requests` 按提交顺序 FIFO）。每个请求记录 `id`、`kind`（`worktree` | `integrate` | `verify`）、`workspace`、`feature`、`task`、`submitter`（提交它的 Session id）、`status`（`queued` | `running` | `done` | `blocked` | `failed`）、`attempts`、`result`、适用时的 `repos` / `closeout`，以及 `createdAt` / `updatedAt` / `startedAt` / `finishedAt`。写入沿用串行读改写 + 临时文件 + rename（与 run/grant store 相同），并发提交不丢更新。
- 入队范围 = 建 task worktree → 集成 merge → 集成后验证三段：`superagent_task` 的 `create_worktree` / `integrate` 与 run loop 的 worktree 创建、集成（内含集成后验证）、验证重跑与 closeout 都提交队列请求。run loop 提交后不等待：它继续派发其它就绪 Task；当没有 in-flight Worker、只剩队列请求时，run 记录 `status: "waiting-integration"`（`runs.json` 持久化，`progress.pending` 记录待处理的 request id），并留在同一次 `superagent_run start` 调用里阻塞 / 长轮询到某个队列请求终态再继续 —— 编排者 turn 不结束，活动租约与 grant 保持，DSH「子智能体」栏显示 running。等待不设时间上限（靠队列请求自己的硬超时）。相同的 `(kind, feature, task, repos, closeout)` 请求在 `queued` / `running` 时再次提交会加入现有请求；已完成的 `integrate` 结果再次提交直接返回同一结果（不会二次 merge）；`blocked` / `failed` 的请求不被复用，重试会新建请求。
- 阻塞等待与唤醒：`WorkspaceRunRuntime.blockedIntegrationWaits` 按 run key 记录本进程内的阻塞等待者（`suspendOrWait` 在持久化 `waiting-integration` 之前加入，恢复 running、返回 suspended 或离开等待时移除）。有等待者时队列终态只由这个循环在同一次 `start` 调用里消费（`applyPendingResults` → 继续循环），Host 不发过期的「还在 waiting-integration，请再调 start」wake（`wakeSuspendedRun` 直接返回，不写 `progress.wokenRequestIds`）。stop（soft / hard）经 `ActiveRunControl.stopInterrupt` 打断等待，循环在 checkpoint 观察 stop 并 finalize 为 stopped（soft 不取消在跑的 Worker；hard 照常取消），finalize 前先用 `applyPendingResults` 应用已到的终态结果。调用方 turn 被 abort 时循环返回 `status: "waiting-integration"`，记录保持 waiting-integration、grant 保持 `started`（可恢复；不记 run-failed、不 finalize）。没有进程内等待者时（abort 后 / Host 重启后）仍走原 wake 路径：队列请求终态后 Host 按请求的 `submitter` 找到 `waiting-integration` 的 run，给该编排者 Session 发消息（`subagents.sendMessage`，从授权该 run 的 Session（总控）所在的 subagent 树发出，已结束 turn 的编排者可被冷恢复）；消息带上 grantId，编排者据此再调 `superagent_run action start`（同一 grant）继续。`waiting-integration` 期间 grant 不作废，只有 run 到达终态才在 finalize 时 `revokeRunGrant`。run 记录持久化 `plan` 与 `progress`（累计 summary、attempts、launched、pending 请求、closeout 等），恢复后沿用同一 plan 继续；等待时 OrchestratorScope 保留；Host 重启时插件挂载从 `run-grants.json` 的持久 grant 重建每个编排者 Session 的 scope（grant 的 `orchestrator` 字段是身份判据，匹配的 run 记录补回委派 `plan`），每次 `agent/created` 冷恢复也在 Worker 工具可见性/策略监听器之前调用 `restoreOrchestratorScope` 重新确认角色，因此恢复后的编排者仍受白名单约束、不会被当成普通 Worker。
- 幂等：应用结果前先从 `progress.pending` 移除已终态的 request，再记录票面/Context/结果；有进程内阻塞等待者时不发唤醒、不写 `progress.wokenRequestIds`，没有等待者时同一段挂起只发一次唤醒（`wokenRequestIds`）；重复唤醒或重复 `superagent_run start` 只继续同一状态机，不再次提交同 key 请求、不重复 merge（队列复用已完成的 `integrate` 结果）也不重复派 Worker（`launched` 与票执行状态）。领域主责没有直连 `start` 路径：所有 start 都来自绑定 grant 的编排者。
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

### 决定：`waiting-integration` 时编排者保持 turn（environment-panel/12）

> 2026-12-20 领域主责与用户 grill 选定 B 并已实现；这里记录决定、实现语义与代价。

- **选定 B**：没有在飞 Worker、只剩集成队列请求时，`superagent_run start` 不再返回 `waiting-integration` 结束 turn，而是在同一次调用里阻塞 / 长轮询到某个队列请求终态，再继续同一循环。turn 保持打开，DSH 自带「子智能体」栏按 turn 是否结束推导的完成态因此显示 running，不再是「完成」。持久记录仍是 `waiting-integration`（活动分栏照旧显示在等的请求；`runStart` 的恢复判定与 `progress` 都沿用）。等待不设时间上限，靠队列请求自己的硬超时走到终态。
- **中断 / abort**：等待监听调用方的 `exec.signal`。abort 时不在 run loop 的 catch 里记 run-failed：循环返回 `status: "waiting-integration"`，记录保持 waiting-integration、grant 保持 started（可恢复）。stop（soft / hard）经 `ActiveRunControl.stopInterrupt` 打断等待，循环在 checkpoint 观察 stop 并 finalize 为 stopped；soft 不取消在跑的 Worker、hard 照常取消，finalize 前把已到的终态结果应用掉（`applyPendingResults`）。
- **过期 wake 抑制**：`WorkspaceRunRuntime.blockedIntegrationWaits` 是本进程的 run-key 集合（`suspendOrWait` 在持久化 waiting-integration 之前加入、恢复 running / 返回 suspended / 离开等待时移除）。集合里有该 run 时 `wakeSuspendedRun` 不发「still suspended, call start again」消息、也不写 `wokenRequestIds`；队列结果由阻塞循环自己消费。没有进程内等待者时（abort 后 / Host 重启后）原 wake 路径继续存在：`deliverSuspendedWake` 先 claim `wokenRequestIds` 再发消息。
- **Host 重启**：`recoverWaitingIntegrationRuns({ initial: true })` 在 run 域注册时扫描全部 `waiting-integration` 记录：`progress.pending` 还有未终态请求就「继续等」（先清掉重启前的 `wokenRequestIds`，队列消费者处理完后走终态唤醒）；没有未决请求（全部终态或不存在）就补发 wake（消息带同一 grantId 与 `action: "start"`）。重启后各 Session 是冷的：startup scan 在授权 Session 未 live 时不消费 wake claim（`deliverSuspendedWake` 返回 false），`agent/created` 时重跑同一幂等扫描，等授权 Session 恢复后再补发（非 initial 的扫描不会在已有 claim 时重复发 wake）。`runStart` 仍接受同 grant 的 suspended resume（waiting-integration / waiting-review）。
- **容量代价与配置 handoff**：阻塞让编排者在 turn 未结束时占 1 个 DSH active child 名额（`maxActiveSubagents` 默认 8，整棵 subagent 树共享的 ActivationPool）。按 grill 结论，DSH subagent 插件配置的 `maxActiveSubagents` 已从 8 提到 24：本机 Host profile `~/.dsh/profiles/desktop/cordis.patch.yml` 的 `- id: subagent` 行已设置 `maxDepth: 2` 与 `maxActiveSubagents: 24`。该设置位于 Host profile，不在本仓库 / 任务 worktree 内。`resolveRunCapacity` 仍只在每次 `start` 入口采样一次（长调用沿用开场时的 maxConcurrent）。
- **其它代价**：一条阻塞的 `superagent_run` 调用没有工具超时（`dsh-tool-call-timeout-policy` 不给未声明 timeoutMs 的工具设超时，DSH 没有 turn 总超时）——等待靠队列请求硬超时；队列积压会让等待更久。`waiting-review` 的语义没有改（仍返回 waiting-review 并让 Host 发消息催整体验收）。
- **测试**：`test/host/async-integration-wakeup.test.mjs`（阻塞等待、无 wake、同 grant 续跑）；`test/host/waiting-integration-blocking.test.mjs`（abort 回可恢复挂起并经终态 wake 续跑、soft / hard stop 打断等待、Host 重启仍有 pending 时续等、无 pending 时补发 wake）。
