# Superagent 工作台 — 运行编排

[English](runs.en.md) | 中文

返回 [DETAIL 索引](../DETAIL.md)。本文件只覆盖「`/workspace-dispatch` 入口与 run 编排、柔和停与硬停、编排者会话与 run grant、恢复、整体 review 与收尾」；跨域通识（工具与 skill、数据与状态、权限与安全边界、Host 配置要求、已知限制）见索引页。

### `/workspace-dispatch` 与 run 编排

- `/workspace-dispatch` 是仅人类可调用的唯一调度入口（总控会话里显式调用；旧的 `/workspace-implement-spec`、`/workspace-run`、`/workspace-batch` 已删除，旧名不再注册），run 授权只来自总控：总控凭 run 权限或已授权批次，经 `superagent_portfolio` 的 `delegate` / `batch_open` 开工；领域主责调用 `superagent_run` 会被拒为 `controller-authorization-required`。一次只处理一个 feature，多 feature 必须先选定。不带参数时用 `ask_user_question` 多选卡列出已知 Workspace 与需求（选 1 个 = 单条，多个 = 批次）；带参数时解析 `{workspaceTitle}.{feature}` 短标识（用 title，不用目录路径）；同名 Workspace 歧义展开各自完整路径、人选择后才执行。单条与批量都写批次记录（24 小时过期、可撤销）。
- 面板的「运行此需求」是同一入口的 Host 转交：领域主责面板对绑定 Workspace 的 ready 需求调用 `superagent-workspace` 的 `run-requirement` action（不是领域主责发 grant）。Host 先校验调用者是该 Workspace 的绑定领域主责、该需求有 spec 且有 ready 票，再把首行是 `/workspace-dispatch {workspaceTitle}.{feature}` 的 user 消息（附精确 workspace root / feature 的 `SUPERAGENT_PANEL_RUN_REQUIREMENT` JSON 行）排入总控 Session 的 prompt 队列。DSH 为它注入 `workspace-dispatch` skill，`latestBatchInvocationSeq` 从总控日志认出这次人类 invocation 并消费其 seq：总控随后 `batch_authorize`（一条需求 = 一个 item 的批次）并 `batch_open`，用总控自己的 grant 派编排者。领域主责的日志里没有 run grant 的 `authorizedBy`，也没有 `superagent_run` 调用。常驻 `portfolio-run-authority` 的自动调度不变（只自动扫 ready）；面板按钮表达「现在就要跑这个」，直接点名一条需求，所以可以和自动调度并存。
- 总控提交计划后由 Host 确定性循环：按票号顺序找就绪 frontier，默认并发 3，受 `worker.maxConcurrent` 与 DSH subagent 容量约束；本 Host 内跨所有 run 的活跃 Worker 总数还受 `worker.globalMaxConcurrent`（默认 6）约束，超过全局上限的派发进入 FIFO 队列（不报错），run 记录 `waitReason` 并在结果 `warnings` 写明等待原因；每个 Task 同时最多一个活动 Worker。
- **Worker 容量分开计数**：每次 `superagent_run start` 采样容量时把占用的子代理分成三类、各算各的：`activeWorkers` 取 Host 级 Worker 限额器当前的 `GlobalWorkerCapacity.active`（只含持有全局 Worker 槽的 Worker，跨本 Host 所有 run 与直接 `superagent_worker` 派发）；`activeOrchestrators` 是仍在运行、且与调用者同一 DSH subagent 树的编排者 Session 数（在 `orchestratorScopes` 登记且 `ctx.agents` 仍存活；树根不计，别的树的编排者也不计）；`otherSubagents = max(0, capacityOf(agent).running − activeWorkers − activeOrchestrators)`（auxiliary reviewer 等其它占用该树 DSH 池的子代理）。Worker 容量 = `min(worker.maxConcurrent, worker.globalMaxConcurrent − activeWorkers, maxActiveSubagents − activeWorkers − activeOrchestrators − otherSubagents)`，其中 `maxActiveSubagents` 为 `capacityOf(agent).limit`。`resolveRunCapacity` 不再用 DSH 的 `limit − running` 直接扣 Worker 名额：编排者只按 `activeOrchestrators` 占它们自己的 DSH 槽，不会再被当成 Worker 或“其它 subagent”重复扣一次，也不占 `worker.globalMaxConcurrent` 的 Worker 名额。读取 `capacityOf` 失败时记 warning，并退回只用 `worker.maxConcurrent` 与 `worker.globalMaxConcurrent − activeWorkers`。
- 固定顺序：读任务图/就绪 → 检查需求 Worktree → 创建任务工作树（入 Workspace 串行集成队列）→ 生成并校验 Task Packet → 启动 Worker → 收 Report → 编排者验收/集成（入同一队列；提交后不等；无其它工作时在同一次 `superagent_run start` 调用里阻塞于 `waiting-integration`，队列请求终态后继续；stop 打断、abort 回可恢复挂起）→ 更新票和 Context record → 下一个。
- run 循环的 done Report 约定：写任务的 done Report 必须在 `commits` 字段列出至少一个 commit SHA，且每个 SHA 都是某个已分配仓库 `baseline..taskBranch` 内的真实提交；只写在 Artifacts 或 Verification 叙述里不算（集成器只读 `commits`，缺失时拒绝并报 `the done Report lists no commits in commits`）。`workspace-to-tickets` 的票模板让新建写任务的验收带上同一条提醒，Task Packet delivery contract 也会重复该要求。
- 集成重试的幂等边界：重复提交在 `queued` / `running` 时加入同一请求，已完成的 `integrate` 直接复用结果；但 Host 重启会把遗留的 `running` 请求放回 `queued`，下次认领时 `attempts + 1`，所以一次 `integrate` 可能在 merge 已经写进 requirement worktree 之后重新进入。重试时若 task branch 已是 requirement HEAD 的祖先（merge-base 即 `state.baseline` 等于 task commit），视为这次 merge 已完成：不报 baseline 不匹配、不再产生第二个 merge commit，继续同一流程的提交范围校验、集成后验证和 done 记录；从未 merge 的分支仍按记录的 baseline 校验并拒绝。
- 非 `done` Report 后最多自动重派一次，且只在总控**预授权有界 repair** 时生效：只允许补已确认 Context fact 引用和/或重新确保既有 Task worktree，不能改变 scope/验收/权限/仓库/只读标记/写边界；无可用 repair 或需要新授权即停止。
- 停止条件保留现场：任务最终 `blocked`/`needs-decision`/`failed`、需要改 scope/验收/权限、没有就绪任务但仍有未完成、或无法在现有授权内修复；集成后验证失败也会停止（`stopReason: verification-failed`）。
- `needs-decision` 的人工闭环：人回答后，绑定 Workspace 的领域主责用 `superagent_task` 的 `answer` action 把答案追加进票的 `## Executions` 并把票放回 `pending`（不手改票文件）；就绪前沿恢复后，控制面可按其现有授权再次调度该票（例如 `delegate` 或重开 run）。`done` 票永不重开，其他执行状态不接受 `answer`。
- `answer` 之后的重跑：`answer` 把票放回 `pending` 后，同一 run 的恢复不会因为本轮 `launched` 已含这张票就跳过它——只要该票在就绪前沿上且没有仍在进行的 Worker 派发或队列请求（`inFlight` / `pendingOps`），run 会再次派发它，Worker dispatch 照常把 `Execution` 从 `pending` 推到 `running`，之后的 done Report → `review` → 集成 → `done` 全程合法。若 answer 发生时旧的 `integrate` 请求还在 running（例如卡在集成后验证），集成在写 done/blocked 前会重读票面：执行态已不是 `review` 时丢弃这份过期结果——不追加 Report、不写状态，结果记为 `superseded`（队列请求以 `blocked` 收尾，后续提交不会复用它）；run 记一条 warning 后继续，恢复为 `pending` 的票再次派发，下一轮 done Report → review → integration → done 才是它的记录。集成 / write-done 路径不会在 `pending` 票上硬写 `done`；验证重跑写结果前同样重读执行态，变了就拒绝记录旧结果。
- `blocked` 的人工闭环：人手工解冲突/合并并跑通验证后，绑定 Workspace 的领域主责用 `superagent_task` 的 `resolve` action 记录处置说明与证据（merge commit / 验证输出），票直接到 `done`（或处置为 `needs-decision` 后再走 `answer`），不伪造 Worker，也不走 `running -> review -> done` 三跳；就绪前沿与 `isIntegrated` 门禁读到的都是同一条真实记录。
- 每个 Task 结果追加一条 agent 推断、待确认的 Context record；run 本身不写实现、不提 PR、不 git push、不合并主干（push / PR / 合并到自己的 feat 分支走领域主责显式调用的 `superagent_git`，主干推进一律被拒）。
- run 与 recovery 共享 feature 级活动租约，key = Workspace 根路径 + feature（`workspaceRunLeaseKey(root, feature)`，格式同 `workspaceRunStateKey`），持久记录在 run state 的 `leases[<key>]`（`{ id, kind: run | recovery, holder, acquiredAt, heartbeatAt, heartbeatCount }`，沿用同一串行读改写 + 临时文件 rename）：租约有效 = 持有者 Session 在 `ctx.agents` 中仍活跃 **且** `heartbeatAt` 未超过 `run.heartbeatTimeoutMs`。同一 Workspace 的不同 feature 可并行；同一 feature 的 live run 期间 recovery 与重叠 start 被拒绝。旧版本写入的 `leases[root]` Workspace 级记录仍被兼容读取：有效时阻挡该 Workspace 的每个 feature，陈旧时随 feature 获取被回收并写明原因。持有者已不在（重启/会话释放）或心跳超时的旧租约可被回收，`warnings` 写明原因（旧 holder / 旧心跳时间 / 超时值 / holder 是否 live）。`activeRuns` 也按 feature key 记录，stop / 清理不会串到同一 Workspace 的另一 feature。进程内 Map 仍做同实例互斥，但不再单独决定租约有效性。

### 领域主责唤醒（planning-wakeup）

- **目标与通道**：唤醒目标固定取 Workspace 记录里的 `planningSessionId`（不是总控、也不新建会话）；投递走 `sessionController.prompt`，形态与 `portfolio-auto-schedule` 的唤醒相同（`mode: 'queue'`，冷会话随之 resume），不新造传输通道。领域主责 `agent.status !== 'idle'` 时同样投递：消息排入当前轮次之后，不打断、不丢弃，本轮结束自然开始下一轮。
- **事件源**：三个。① `superagent_task` 的 `set_execution` / `append_report` 写完票后判定新状态，转入 `blocked` 或 `needs-decision` 时发一次信号（`append_report` 判定的是 Worker Report 状态：即使票的 `**Execution:**` 仍为 `running`，Report 已 blocked / needs-decision 也进入 person 阶段）；`running` / `done` / `failed` 等其它状态不发信号。② `need_you` 是计算出来的（`needYou()` 每次扫 `.scratch`），因此不监听持久事件，而是在每次盘点时把「本次 need_you 条目集合」与进程内上次快照比较，集合变化才算一次事件；快照由 Host 启动的那次全量盘点重建。③ 总控经 `requestRepair` 写入一条 `open` 请求后发一次信号。清单同时汇总当前 Workspace 的 need_you 行与全部 open 修复请求。
- **去抖与去重**：事件本身不投递，只标记「该 Workspace 有待办」；默认 250ms 的短窗口结束后做一次汇总投递，所以同一批里多张票同时转 `blocked` 只唤醒一次，清单包含全部条目。同一动作重复（Report 幂等重复、刷新同一条 open 请求）不改变清单，不重复唤醒；清单为空时不投递任何消息，不产生空唤醒。
- **消息约定**：首行固定 `SUPERAGENT_REPAIR`；第二行 `SUPERAGENT_REPAIR_ITEMS ` 后跟条目 JSON（ticket 条目带 `task` / `execution` / `waitsFor`，repair 条目带 `requestId` / `requestKind` / `risk` / `status`）；第三行 `SUPERAGENT_REPAIR_STATE ` 后跟状态 JSON `{ version, capturedAt }`；其余为人类可读摘要，列出票号与状态、open 请求条数与 major / routine 分布。消息声明这是汇总而非执行指令。
- **新鲜度与版本**：事件只把该 Workspace 标记为待办，事件里的旧状态不会被读回（`task` / `feature` / `execution` / `requestId` 都不参与生成消息）；消息里的每个状态值都在生成消息的同一轮 flush 里从投影（`needYou()` 与修复请求台账）实时读取。因此「事件触发 → 状态变化 → 消息投递」带的是**变化后**的值，投递前已结算的请求不会出现在 open 清单里。`version` 恰好是这份条目快照的确定性 SHA-256 内容指纹（`planningWakeupStateVersion`，与条目顺序无关；任一 `execution` / `waitsFor` / `status` / `risk` 变化都会得到不同版本），`capturedAt` 是读取这些值的 ISO 时间。收到消息的一方重新读取当前 `need_you` 清单与 open 修复请求，用同一函数即可重算版本：版本相同说明该快照仍是最新，不同则说明消息已过时。清单未变时版本不变、也不会重复投递，所以再次触发同一条唤醒保持幂等。
- **启动兜底**：`ctx.effect` 在插件启动时做一次全量盘点：重建每 Workspace 的进程内快照，并把停机期间错过、当前仍非空的清单补发一次；之后完全事件驱动，不增加周期扫描 tick。进程内快照不落盘，所以重启后的首次盘点把每个非空清单当作可能漏发处理（幂等的信息汇总，重复一次无害）；空清单仍然保持静默。
- **边界与测试**：扫描经 `withPlanningWakeupScanBinding` 走 `TaskOperations.needYou`，该绑定只接受 wake-up 自己的内部 scan Agent，并复核 Workspace 记录的 `planningSessionId`，因此领域主责冷启动的 Workspace 也能盘点而普通调用者的绑定不被放宽。`src/planning-wakeup.ts` 是唯一实现；单测 `test/planning-wakeup.test.ts` 覆盖三个事件源、去抖合并、空清单、忙时 queue 与清单去重，并覆盖新鲜度契约（「事件触发 → 状态变化 → 消息投递」带变化后的值，且版本可从当前清单重算；同一清单的重复投递保持幂等）。真实 Host 契约测试 `test/host/planning-wakeup.test.mjs` 覆盖「票转 blocked → 领域主责恰好收到一条含该票的消息」、去抖窗口内状态再次变化后的唤醒（带变化后的 `needs-decision` 值与相符的 version 状态行），以及回到同一清单不会再次投递同一条唤醒。

### 停止：柔和停与硬停

- 人可随时停：`superagent_run` 的 action `stop`（参数 `mode: "soft" | "hard"`，省略即默认 `soft`），或面板中的停止区（柔和/硬两种模式显式可选，默认柔和）。面板命令 `superagent-run`（`{ action: "stop", mode?, feature? }`）与工具 action 调用同一个 `operations.stop`、同一套拥有者/祖先校验。同一 Workspace 有多个 feature 的 run 同时活跃时，stop 必须给出 `feature`；省略会以 `feature-required` 拒绝并列出活跃 feature（只停指定 feature，不影响其它 feature 的 run）。
- 循环在**每轮和每次等待前**检查停止信号（显式 stop 请求或调用方 abort signal）；观察到后停止派发新 Task、结束循环并 `finalize`，`finally` 释放该 feature 的租约。例外是 `waiting-integration` 的阻塞等待：调用方 abort（turn 被取消）时循环返回可恢复的 `waiting-integration`（记录不改、grant 不撤、不 finalize），下次终态唤醒或同 grant 的 `start` 继续；显式 stop 则经 `ActiveRunControl.stopInterrupt` 打断等待并照本节语义 finalize。
- `waiting-integration` 阻塞等待期间 `activeRuns` 仍在：soft / hard stop 经 `ActiveRunControl.stopInterrupt` 打断等待，循环在 checkpoint 观察 stop 后先 `applyPendingResults` 应用已到的终态结果再 finalize 为 stopped（soft / hard 的 Worker 语义不变）。
- 柔和停（默认）：不再派发新 Task；在跑的 Worker 不被打断、照常跑完并收 Report/集成，然后 run 以 `stopReason: "soft-stop"` 结束。
- 硬停（显式）：对在跑的 Worker 用调用方 live Agent 的 `{ kind: "ancestor" }` 权限调用 `ctx.subagents.interrupt` 取消其 activation；每张在跑的票 `running -> blocked`，追加一条 blocked 执行记录，worktree、任务分支提交与现场保留，**不写 `failed`**。run 以 `stopReason: "hard-stop"` 结束。尚未发布的派发看到 hardStop signal 也记 `blocked`。
- run 因其他原因停下（`stopped`：柔和停 / 硬停、另一张票 blocked / failed / needs-decision、容量耗尽、无就绪任务、集成失败等）时，finalize 把 feature 中仍处 `review` 的票转 `blocked`（Worker Report 与现场保留），在结果 `warnings` 里逐票写明；这些票随后进入 `need_you`，由人决定继续还是结束。
- run 以 `dispatch-failed` 停下（例如创建 task worktree 前发现需求 worktree 不干净）时，没有票进入 person 阶段；`need_you` 另派生一行 `run-dispatch-failed:<feature>`（`stage=person`、`waitsFor=blocked`、`execution=failed`），标题与 `errors` 就是 run 的 `stopMessage`，因此失败原因（含具体脏文件路径）不用再进仓库查。该行只由 run record 派生，不改任何票；下一次 run 会把状态覆盖回非 stopped。
- run 真正开始之前先做契约 tag 预检：`start` 在解析 plan 之后、取租约 / 标记 grant 开始 / 写 run record 之前，校验 plan 引用到的每个 `contract` 仓库在仓库表里的 `契约 tag` 存在（`refs/tags/<tag>^{commit}`，本地，不 fetch）。缺失或不存在的 tag 以 `contract-tag-missing` 拒绝（details 带每个问题仓库 / tag），不启动 run、不派发 Worker，并在 `orchestrator-failures.json` 记一条 `kind: contract-tag-missing`；`need_you` 据此派生 `contract-tag-missing:<feature>` 行（`stage=person`、`waitsFor=blocked`、`execution=failed`），标题与 `errors` 逐条写明哪个契约仓缺哪个 tag。补 / 换 tag 后同一张 grant 仍可 `start`；成功 start 清除该行（与旧 orchestrator failure 清除同一路径），无需重新授权。
- 权限：只有 run 的拥有者（发起 `start` 的会话或编排者）或其创建祖先链上的 live Agent 可以 stop（总控是编排者的父，经祖先链授权；面板以命令接收 Session 为 actor）。越权调用抛 `stop-not-authorized`，不取消任何 Worker；Worker 仍不能调用 `superagent_run`。
- stop 不自动续跑：run 终态后其 grant 照旧作废；下一次 run 需要总控按 run 权限 / 批次重新签发 grant。硬停留下的 `blocked` 票与任务分支提交保留，供后续 run 续跑。

### 编排者会话与 run grant

- 总控的 `superagent_portfolio` `delegate` / `batch_open`（`workspace` + `feature` + `plan`）签发一张持久 run grant 并派生一个编排者子 Agent 会话后立即返回（`orchestrator` Session id、`orchestratorName`、`grantId`、`authorizedBy`）；总控的 turn 随即空闲，可继续与人对话。`superagent_run` 的 main 路径（issue、delegate、非编排者 start）只接受总控 Session；领域主责调用被拒为 `controller-authorization-required`。`start` + 绑定编排者的 grantId 是编排者路径。
- grant 记录 `{ id, workspace, feature, authorizedBy, orchestrator, issuedAt, expiresAt, status, invocationSeq?, startedAt?, startedBy?, revokedAt? }`，保存在 `$DSH_HOME/data/dsh-superagent-workbench/run-grants.json`（串行读改写 + 临时文件 rename）。同一 feature 同时只允许一张有效 grant；未启动 24 小时过期只阻挡尚未启动的 run；run 进终态在 finalize 时作废。总控的 `superagent_portfolio` `delegate` / `batch_open` 签发 grant 时不消耗调用方日志里的 invocation，也不依赖 cwd；正常开工走这条路。
- 编排者由官方 `spawn` subagent 创建（`name`、`childId` = grant.orchestrator、`parent` = 总控、`cwd` = `<workspace>/.scratch/<feature>/`（`orchestratorWorkingDirectory`，delegate 时设置）、`delivery: caller`），`origin: subagent`、delegation depth 1；一次 run 一个、与 grant 一一对应，run 结束（激活结果落定）后释放编排者角色。命名 `orchestrator-<feature-slug>-<grantId 前 8 位>`；preset 继承总控当前 preset（不传 `agentPreset`）；模型路由继承总控当前模型（不传 `agentOptions`）；初始 prompt 声明 `Superagent Run Orchestrator` 并给出 grantId 与唯一启动动作 `superagent_run action start`，不把 plan 交给模型改写；run 全部完成并集成后，由编排者用 `superagent_review` 的 `status` / `record`（可写 findings 文本）/ `auxiliary` 做该 feature 的整体 review。prompt 说明这是 Host 硬检查，而不是只靠 prompt 提醒。
- 编排者的 cwd 是 feature 目录：它让 DSH 的 AGENTS.md 链自动带上 `.scratch/<feature>/AGENTS.md`。DSH 的链由 cwd 与最近的项目根标记决定（默认只有 `.git`）；桌面 profile 的 `cordis.patch.yml` 已为 `agent-instructions` 配置 `projectRootMarkers: ['.git', 'WORKSPACE.md']`（`- id:` patch 会整段替换该条目的 `config`，需同时保留基础层的 `maxBytes`），因此即使 Workspace 不在 Git 仓库下（没有 `.git`），`WORKSPACE.md` 也会把工作区根锚定为项目根，工作区级 `AGENTS.md` 与 feature 级文件一起加载；没有 feature 级文件时不报错、链保持原样。修改这份 profile 配置需要重启 DSH 才生效；没有 `.git` / `WORKSPACE.md` 等项目根标记时 DSH 以 cwd 为项目根，链只含该目录。Workspace 解析仍走 delegation 时登记的 scope root（`withOrchestratorWorkspaceBinding`），不依赖 cwd；Worker 的 cwd 不变（task worktree）。
- subagent label 与 name 层级：编排者的 `startActivation` label 是 `编排者 · <feature>`（英文 Host 为 `Orchestrator · <feature>`，复用 `hostLanguage` 判断）；Worker 的 label 是 `Worker · <taskId>`，spawn `name` 为 `worker-<taskId 的 slug>-<workerId 前 8 位>`（≤32 字符，workerId 后缀保证同一编排者重派同一票时 name 仍唯一）。`orchestrator-` / `worker-` 前缀让 DSH 的 `path` 与悬停「来自：…」显示 `<orchestrator name>/<worker name>` 层级。DSH 自带「子智能体」分栏不改（由别的包注册）；其扁平 label 已能一眼区分两种角色。该栏的完成态由 DSH 按 Session turn 是否结束推导（activation `label` 是创建时固定的 durable creation label），编排者挂起时必然显示「完成」，不能拿它判断 run 状态；run 的真实状态看本插件的「运行」活动分栏，见 [DETAIL 的已知限制](../DETAIL.md)。
- 编排者调用的是同一个 `superagent_run` Host 循环（同一份 `createWorkspaceRunOperations`）。`delegate` 把总控的 Task Packet plan 克隆后存入 `OrchestratorScope`；编排者 `start` 省略 plan 时使用它，传入不同 plan 抛出 `invalid-plan`（不能改 goal / acceptance / nonGoals / permissions / repos / facts / readOnly / 写边界）。run state 的 `planningSessionId` 是 `authorizedBy` 的 Session（总控委派的 run 即总控），`owner` 记录编排者 Session。run 记录还带 `heartbeatAt` / `heartbeatCount`：run 循环按 `run.heartbeatIntervalMs` 用 `store.run` 串行写 run state，并同时刷新 feature 租约心跳；run 进入终态后停止心跳并释放租约。
- 显示时区与格式：`src/time-display.ts` 的 `resolveTimeDisplay(ctx, agent)` 从 `ctx.sessionQuery.readSession(agent.id)` 读取最近一个 `turn/start` 之后（含该事件）的 `user/message`，收集 `source.kind === 'user'` 的 `source.clientTimeZone`。唯一有效（`UTC` 或 IANA Area/Location，按 `Intl` canonicalize）时用它；缺失、多个不同值或无效时回落。回落优先读 `ctx.get('loader')` 中 state 为 ACTIVE 的 `@deepseek-ai/dsh-time-context` 条目的 `fiber.effectiveConfig.timeZone`（该插件不暴露 service；这是 Cordis 公开 loader 与 Fiber 的公开读取，与其它 DSH 插件一致），读不到或无效时用 `new Intl.DateTimeFormat().resolvedOptions().timeZone` 进程时区。`formatDisplayTime(iso, zone)` 用 `Intl.DateTimeFormat('en-US', { timeZone, year/month/day/hour/minute/second, hourCycle: 'h23', timeZoneName: 'longOffset' })` 输出 `YYYY-MM-DD HH:mm:ss +HH:MM (IANA zone)`，时区名取 `formatter.resolvedOptions().timeZone`；未硬编码任何偏移，无法解析的时间串原样返回。`superagent_run action status` 的 `message` 对 `heartbeatAt`、`startedAt`、`updatedAt`、`stoppedAt` 全部调用同一 formatter（并新增 `Run times: started …; updated …[; stopped …].` 行）。`runs.json` 与工具结果的结构化时间字段（`run.startedAt` / `updatedAt` / `stoppedAt` 等）保持原 ISO UTC 值，不做任何改写。
- 编排者权限是角色白名单（`worker-policy` 按正式 Session id 判定，Worker 的策略不变）：`superagent_run`（`start`/`status`/`stop`）、`superagent_task`（`list`/`need_you`/`readiness`/`set_execution`/`append_report`/`create_worktree`/`cleanup_worktree`/`integrate`）、`superagent_task_packet`、`superagent_worker`、`superagent_review`（仅 `status` / `record` / `auxiliary`），以及只读 `read`/`glob`/`grep`；编排者没有也不依赖 `send_message`，终态上报写在 final answer 里。`superagent_worker`/`superagent_task_packet` 的参数必须与总控委派的 plan 完全一致，否则被 `ORCHESTRATOR_DEFINITION_FORBIDDEN` 拒绝；`issue` 被 `ORCHESTRATOR_RUN_ACTION_FORBIDDEN` 拒绝；`superagent_review record` 带 `findingTasks` 被 `ORCHESTRATOR_DEFINITION_FORBIDDEN` 拒绝，`close_issues` 被 `ORCHESTRATOR_REVIEW_ACTION_FORBIDDEN` 拒绝；白名单之外的 `superagent_context`、`superagent_workspace`、`superagent_init`、`superagent_recover`、`superagent_context_brief` 与非白名单工具被 `ORCHESTRATOR_TOOL_NOT_ALLOWED` 拒绝（均有可读 reason）。Worker 与辅助审阅者仍拒绝全部 `superagent_*` 插件工具。
- 编排者不是领域主责绑定：`withOrchestratorWorkspaceBinding` 让 Workspace 操作在 `requireBoundMain` 时用 `OrchestratorScope.workspace`（即 grant 的 `workspace` 根路径）返回绑定结果。`start` 的编排者路径还需通过 grant 根校验：grant 存在且 `orchestrator` 等于调用 Session、`workspace` 仍是已注册的 Superagent Workspace，且 `planningSessionId === authorizedBy` 或 `authorizedBy` 是已记录的总控 Session、布局检查 `valid`；失败抛 `workspace-changed`/grant 错误，且在租约、run state、任何派发之前，绝不启动 run。
- 编排者深度：总控（depth 0）→ 编排者（depth 1）→ Worker（depth 2），因此 `subagent.maxDepth` 必须 ≥ 2。`delegate` 在签发 grant 前检查 `ctx.subagents.resolveMaxDepth()`，不足时落 `launch-failed` need-you 行并抛 `subagent-depth-insufficient`（带当前值与至少 2 的可读提示）；`start` 前再以实际 `delegationDepthOf(agent)` 校验一次。不静默失败，也不擅自提高 Host 设置。
- need-you 追加派生「编排者失败」行：`orchestrator-failures.json` 保存每 Workspace feature 最近一条 `{ workspace, feature, kind: launch-failed | run-start-failed | model-error | report-missing | contract-tag-missing, message, grantId?, orchestrator?, at }`。`task-operations.needYou` 把每条失败经 `orchestratorFailureNeedYouRow` 变成 `id = orchestrator-failure:<feature>` 的合成 `TaskView`（`stage: person`、`waitsFor: blocked`、`execution: failed`、标题含原因与 “Re-authorize or retry”），随现有 `need-you` 工具输出返回，不写票文件。派发失败（含 depth 不足）、`start` 抛错（先于 run 启动）与模型报错（`stopReason` 非 `completed`，含诊断）都会写行；编排者 `completed` 却没有启动 run 也记 `run-start-failed`；编排者未启动 run 就终止时，其 `issued` grant 会被撤销（reason `orchestrator-failed`），以便总控按 run 权限 / 批次重新签发 grant；成功的 `delegate` 或成功的 `start` 清除旧行。

### 恢复

`superagent_recover` 处理 Host 重启或插件重载：

- 扫描本 Workspace/feature 的 `running` 任务及其 Worker Session 引用；缺失的进程状态绝不当作成功。
- 先解析 feature，再取得（或回收）该 feature 的 recovery 租约（旧 `{root}` 记录兼容读取）；`leases` 中 holder 已不活跃（例如重启后的编排者会话）或心跳超时的陈旧租约被回收，原因进入 `warnings`；同 feature 租约仍有效时以 `workspace-busy` 拒绝（同一 Workspace 的其它 feature 不受影响）。
- 读取 Worker Session 的最终结构化 Report：有效则按 Report 规则追加并映射执行状态（`done` → `review`）；无效或缺失则记为 `failed`。
- 幂等：重复进入不会重复追加 Report、清理、合并或启动 Worker；已 `done` 的任务跳过。
- 只结算：不重建编排者会话（不调用 `subagents.startActivation`）、不重新派工、不签发新 grant；run record 的 `owner` 保留原值，状态置为 `stopped`（`stopReason: host-restart-recovery`），并释放回收到的租约。
- 不改变 triage `Status`、不回滚已集成的 merge、不删除未提交内容；保留工作树/分支，并把需要人跟进的条件写进结果与 Context record。

### 整体 review 与收尾

`superagent_review` 只在所有 Task 都 `done` 且已集成后允许记录，且每个完成的 Task 集只做一次。「已集成」的判据是票内存在 `done` + `reference: integration:<task>` 的执行条目：集成+验证一次通过时由集成写入；集成成功但验证失败、之后验证重跑通过时，由重跑在 `verification:<task>` 条目之后补写同样格式的一条，重复重跑不会重复追加。

- 该 feature 的 run 编排者或领域主责自己做 review，或调用 `auxiliary` 通过官方 subagent runtime 派只读辅助审阅者（无 Task 票、不是 Worker，只允许只读工具与 `structured_output`）。编排者可调用 `status` / `record`（可写 findings 文本）/ `auxiliary`，但 `record` 带 `findingTasks` 被拒、`close_issues` 被拒。领域主责不再被要求做这个 feature 的整体 review，但仍保留定义与 Context 权威。
- 评审按工作区约定落盘：PR 前 `.scratch/<feature>/reviews/<agent>.md`，有 PR 时 `docs/pr/<n>/review-<agent>.md`，并在最后完成的 Task 的 `## Executions` 中追加 `review:` 引用。
- findings 必须转成新 Task（领域主责可用 `findingTasks` 建票；编排者不能用 `findingTasks`，应把 findings 文本报告给领域主责或人）或留给人工，绝不能带着 findings 报 pass。review verdict 是 findings 时，正在 `waiting-review` 的 run 被标 `needs-decision` 并进入 `need_you`（`run-needs-decision:<feature>`），**不自动建票**。
- **评审记录与 run 记录的同步时机**：`superagent_review record`（以及最终走同一个 `record` 的 `auxiliary`）写完评审记录后，在同一次调用内结算该 feature 的 run 记录，不依赖之后的扫描或 run loop。`waiting-review` 的 run 记录 `pass` → `completed`、`findings` → `needs-decision`（`stopReason: review-findings`）；已经因 findings 停在 `needs-decision` 的 run，在之后一条 `pass` 评审覆盖当前全部票（`reviewedTaskIds` 与当前票集合一致）时也会推进为 `completed`，清掉 `stoppedAt` / `stopReason` / `stopTaskId` / `stopMessage`，于是 `need_you` 不再从它派生 `run-needs-decision:<feature>` 行。不覆盖当前全部票的 pass 或仍是 findings 的评审不会结算它。`running` / `waiting-integration` 的 run 仍留给自己的循环，终态 run 不回退；grant 在这条 run 第一次变成终态时撤销。幂等重放同一个 record 请求也走同一条结算路径。
- Host 硬检查：委派 run 的全部 Task `done` 且集成后，没有当前 pass review 就不算完成，run 停 `waiting-review`（状态保留）。Host 把评审提示 steer 进仍在运行的编排者：**同一次 `superagent_run start` 的同一个 turn** 的下一个 step 就能看到提示并执行 `status` → `record` / `auxiliary`，不结束 turn、不等 Host 的 `SUPERAGENT_REVIEW_REQUIRED` wake，因此子智能体栏不会在等待评审时短暂显示「完成」。评审判断仍由模型做，loop 不代替，也不在 start 里阻塞等 review（Host 的 wake 只有在 start 返回后才可能发出，阻塞会死锁）。`superagent_review record` 的结算路径不变：`waiting-review` 的 `pass` → `completed`、`findings` → `needs-decision`。已经提示过的 run 不重复提示（持久化的 `progress.reviewWoken`，包括旧 wake 路径已提示过的 run，再次 `start` 时不发新提示）。若编排者忽略同 turn 的提示直接结束 turn，Host 仍保留旧 wake 作为 fallback：等它的 turn 真正结束且 run 仍是 `waiting-review` 时补发一次 `SUPERAGENT_REVIEW_REQUIRED` 新 turn 提示；评审已结算（record 的 settle）则不发，所以两条路径不会重复提示。因票失败 / 阻塞中途停下时不做 review，直接 `stopped` 并把失败票的现场留在 `need_you`。
- 收尾摘要包含已完成 Task、未决问题、仍未修复的 bug 票、可关闭的外部 issue、保留的工作树/分支和人工下一步；run 不自动改实现、创建 PR、push 或合并主干（`superagent_git` 是领域主责显式调用的单独能力，主干推进一律被拒）。
- `close_issues` 仅领域主责可在人显式授权后调用（编排者被 `ORCHESTRATOR_REVIEW_ACTION_FORBIDDEN` 拒绝）：人可勾选收尾列出的具体 issue，或明确同意整批 `closeAllCloseable`；未授权时只返回可关闭列表且不动外部状态。关闭结果/失败原因回写票内，已关闭的 issue 不重复调用。

### Feature 状态投影（`feature-state`）

- run 记录只是 feature 投影的输入之一。`src/feature-state.ts` 从票、run、整体 review、修复请求与会话现算每个 feature 的 `{ feature, hasSpec, stage, flags, counts }`，不落盘、不缓存跨调用；完整定义见[任务与工作流](tasks.md) 的「Feature 状态投影」，此处记下与 run 的关系和同一套定义。
- 8 个 stage 固定按下面的顺序判定，第一个命中即返回：`empty` → `done` → `unreviewed` → `running` → `waiting` → `ready` → `stalled` → `stopped`。

| 顺序 | stage | 判据 |
| --- | --- | --- |
| 1 | `empty` | 没有 `.scratch/<feature>/spec.md`，或有 spec 但没有任何票 |
| 2 | `done` | 票全部 `Execution: done`，且有覆盖当前全部票的 `pass` 整体 review |
| 3 | `unreviewed` | 票全部 `Execution: done`，但没有当前的 `pass` 整体 review（含 run 停在 `waiting-review`） |
| 4 | `running` | run 记录状态为 `running` |
| 5 | `waiting` | run 记录状态为 `waiting-integration` |
| 6 | `ready` | 存在 `execution=pending` 且 `Blocked by` 全部 done 的票（`TaskView.ready`） |
| 7 | `stalled` | 没有可推进的票、没有 run 在跑，且 run 不是以 `stopped` / `failed` 结束（典型：票全部 blocked） |
| 8 | `stopped` | run 以 `stopped` / `failed` 结束，且之后没有新的 ready 票（顺序 6 会先命中） |

- run 状态映射：`running` → `running`（4）；`waiting-integration` → `waiting`（5）；`waiting-review` → `unreviewed`（3，不是 `waiting`：票已全 done 只差整体验收）；`stopped` / `failed` 在没有任何新 ready 票时才落到 `stopped`（8），之后出现 ready 票会先在 6 命中 `ready`；`completed` 只有「票全 done + 当前 pass 整体 review」才落到 `done`（2），否则按余下顺序判定。
- 3 个 flag 仍独立于 stage：`blocked`（有 `execution=blocked` 的票）、`awaiting-human`（有 `TaskView.stage === 'person'` 的票）、`repair-request`（有 `open` 的修复请求）；`counts = { total, done, blocked, ready }`，其中 `ready` 与 `TaskOperations.readiness().ready` 同一谓词，`awaiting-human` 与 `needYou()` 的 `stage === 'person'` 同一判据，`done` 的当前 review 与 run 完成门禁同一判据（`reviewedTaskIds` 覆盖当前票集合且 verdict 为 `pass`）。
- Workspace 聚合的 `sessions` 段是 Workspace 级的（不按 feature 重复）：`controller` / `planning` / `orchestrators` / `workers`，每项 `{ sessionId?, state }`，`state` 由 `ctx.agents.get(sessionId)` 现查为 `idle` / `busy` / `cold` / `unrecorded`。编排者 id 取 run record 的 `owner`（缺 `owner` 的旧记录退回 `planningSessionId`），Worker 只列 `execution=running` 的票上的活动 `worker`。投影只读：不修改票、run、grant、修复请求或会话，也不写任何文件。

- 投影的两个只读暴露入口共用同一份实现：模型工具 `superagent_status`（`src/feature-state-tools.ts`，`src/index.ts` 注册）与面板只读 route 的 `action=state`（`src/workspace-read-route.ts`）。两者都只经 `createFeatureStateReader` 调用 `feature-state.ts` 的 `createFeatureStateOperations`；`runs.json` 的 run 记录只是它们每次现算的输入，只读入口不写 run 记录、租约、grant、修复请求或会话状态，连续调用结果稳定。工具入参 `{ workspace?, feature? }`（`feature` 省略时返回 Workspace 聚合 `{ workspace, features, sessions }`），route 的 `state` action 与 `overview` / `need-you` 同一套 admission / sessionId 校验并返回与工具相同的 Workspace 聚合（同一形状、同一取值）。形状只增不改，`stage` / `flags` 为开放字符串，未知值由消费方降级；两个入口不得各自实现或分叉形状。真实 Host 契约测试在 `test/host/feature-state-route.test.mjs`。

### run 域代码结构（`src/workspace-run/`）

`src/workspace-run-operations.ts` 现在只是门面：原 public 导出、`WorkspaceRunError`、`resolveWorkspaceFeature` 与 `createWorkspaceRunOperations(ctx, deps)` 的签名均不变，调用方 import 路径不需要修改；实现按下述职责拆在 `src/workspace-run/`，由 `operations.ts` 组装。

- `contracts.ts`：公开请求/结果/错误契约、内部 `StopState` / `ActiveRunControl` / `SettledDispatch` 类型、`WorkspaceRunDeps` 与已解析的 `WorkspaceRunRuntime`。
- `plan.ts`：feature 与 plan 解析、repair 校验归一化、显式调用扫描、Task Packet 组装、Context record 辅助及进度纯函数。
- `grant-authority.ts`：绑定 Workspace 根、编排者 grant 的 Workspace 根校验、委派 plan 不可变更的校验。
- `lease-capacity.ts`：feature 级 run 租约的获取/回收、Worker 容量计算与 run 心跳定时器。
- `run-control.ts`：停止检查点的判断，以及 run owner / 祖先链权限判断。
- `run-state.ts`：单次 run 的可变状态，以及进度、Task 状态、结果与全局 Worker 容量 waitReason 的持久化辅助。
- `worker-dispatch.ts`：Task Packet 校验、worktree 请求的发起/继续、Worker 派发、settled 结果处理与一次预授权 repair 重试。
- `integration-queue.ts`：集成队列请求的提交/回收与结果应用（integrate / verify / closeout），以及 waiting-integration 的阻塞等待（`suspendOrWait` / `waitForPendingTerminal`）、中止返回的摘要与 stop 打断。
- `run-lifecycle.ts`：`runStart` 的启动校验、状态初始化、主循环、整体 review 门禁与 finalize。
- `orchestrator.ts`：grant 的 issue / status / stop / delegate、挂起 run 的唤醒消息（进程内阻塞等待时抑制；abort 后 / Host 重启后保留）、Host 重启的 `recoverWaitingIntegrationRuns` 扫描与编排者终态 report 处理。
- `operations.ts`：解析 store 与心跳等默认配置、创建共享 runtime，并组装上述域。

恢复逻辑仍由既有的 `src/run-recovery-operations.ts` 承担（该文件原本就不包含在这个 3506 行文件中；本次未改）。此次拆分只搬移代码与调整 import/scoping：判据、日志文本、错误码、状态转换与时序均未改变。

### 按域注册（`src/register/`）

- `src/index.ts` 的 `apply()` 只做：校验 `Config` → `createRegisterShared` 构造 `shared` → 依次 `registerWorkspace` / `registerTasks` / `registerRuns` / `registerPortfolio` → 完成延迟注册 → 集中安装角色策略与 `portfolioAutoScheduler`。`shared`（`src/register/shared.ts`）只含跨域依赖（store、git、有效 `Config`、run / 租约 / 权限读写句柄），各域自己创建 operations；角色恢复监听先于各域的 Worker 可见性监听注册（`agent/created` 串行派发）。
- `src/register/runs.ts` 的 `registerRuns(ctx, shared)` 创建并注册 run 域：`createFinalReviewOperations` 与 `superagent_review`、`createWorkspaceRunOperations` 与 `superagent_run`、`createRunRecoveryOperations` 与 `superagent_recover`。调度 skill `workspace-dispatch` 由 `registerPortfolio` 注册。它从 `shared.tasks` 取 TaskOperations / worktree / Task Packet / Worker / 集成句柄，从 `shared.workspace` 取 Workspace / context operations，并读写共享的 run / grant / lease / review store。
- 其余域：`src/register/workspace.ts` 负责 Workspace / init / context / 只读 route / workspace 命令，`src/register/tasks.ts` 负责 Task 与 Worker、planning wakeup、Task Packet、worktree / 集成 / 外部 issue / repair，`src/register/portfolio.ts` 负责总控、run authority、批次与 `workspace-dispatch` skill。`index.ts` 只 `export *` 再导出各域导出，调用方 import 路径不变；新增 run 域工具只改 `src/register/runs.ts` 与工具文件。完整分工见[任务与工作流](tasks.md)的「按域注册」。

### Host 测试按域拆文件（`test/host/`）

- `test/host/*.test.mjs` 是真实 Host 契约测试；`pnpm test:host` 用该通配自动收集所有主题文件（`--test-concurrency=1`），新增文件不需要改脚本。`test/host/helpers/` 只放共享 fixture，不会被当成测试收集。
- 新增 host 测试放进与改动域同名的文件，**不再**追加到 `orchestrator.test.mjs` 末尾：该大文件已按主题拆分并删除，拆成 `orchestrator-delegate.test.mjs`（委派后领域主责继续对话）、`orchestrator-grant.test.mjs`（grant 白名单 / 定义权与重启后由持久 grant 恢复）、`orchestrator-review.test.mjs`（整体 review、辅助审阅者、findings 与缺 pass review 的硬检查）、`orchestrator-failure.test.mjs`（编排者失败记录与 need-you）和 `orchestrator-scope-recovery.test.mjs`（编排者 scope 释放）。拆分前后 `test:host` 的用例数与通过数一致。
- 共享的真实 Host fixture（启动 Host、脚本化 LLM adapter、常用工具名与 Workspace / Task / grant fixture）在 `test/host/helpers/orchestrator-fixture.mjs`；主题文件只保留该域自己的脚本化用例。
