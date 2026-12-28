# Superagent 工作台

[English](DETAIL.en.md) | 中文

在 DeepSeek Harness 里，把一个需求做成可初始化、可交接、可编排的工作区。

它是 `dsh-feature-workbench` 的完整继任者，按官方 DSH 插件契约从零开发；不在运行时依赖旧插件，插件 id、数据目录、工具前缀和右侧栏页签互相独立。

## 它解决什么

| 问题 | 本插件的做法 |
| --- | --- |
| 新需求从零搭工作区、补 AGENTS/PRD/design | 固定四类初始化范围，面板/工具/skill 共用同一 Host 操作 |
| 决定散落在聊天里，交接时丢上下文 | `docs/notes/context.md` 耐久账本 + ≤500 token 的 context brief |
| 需求拆成任务后缺执行状态和调度依据 | Task 票执行状态、`Blocked by` 就绪 frontier、并发上限 |
| 大需求一次性做完风险高 | 每个 Task 一个临时 Worker，独立任务工作树，结构化 Report 后由编排者验收并集成 |
| 执行过程需要人盯 | 总控授权后确定性循环；只在失败/需决策/需授权时停下 |
| 结束后没人做整体把关 | 所有 Task 完成后只做一次整体 review；Host 硬检查：没有当前 pass review 时 run 不算完成并主动催编排者，findings 转 needs-decision 进 need_you，中途失败不做 review；收尾摘要交给人 |

## 核心模型

- **Workspace**：需求目录，持有仓库 Worktree、`AGENTS.md`、`WORKSPACE.md`、`docs/`、`.scratch/<feature>/` 和上下文记录。
- **Workspace 标题唯一**：这是本插件自己的约束（DSH 本身允许重复 title）。创建、首次导入或发现（enter）新 Workspace 时，title 与 `workspaces.json` 里已有记录的 title 相同就以 `workspace-title-duplicate` 拒绝，错误要求改名（面板错误文案走 `src/client/messages.ts` 的 zh/en，面板标题框下方也有唯一性提示）；改名后可创建，不同名不受影响。只约束未来的写入：已有记录不回溯校验，历史重复标题仍可列出、进入、导入已登记的 root 与释放，对已登记 root 的 import / enter 不检查标题。导入的 title 取显式 `title` 或 `WORKSPACE.md` 的一级标题，创建取显式 `title` 或目录名；布局不合法或路径非空仍按原有错误拒绝。
- **调度入口的可见变化**：旧的 `/workspace-implement-spec`、`/workspace-run`、`/workspace-batch` 已删除，统一为总控会话里的 `/workspace-dispatch`：不带参数用 `ask_user_question` 多选卡列出已知 Workspace 与需求（选 1 个 = 单条，多个 = 批次）；带参数解析 `{workspaceTitle}.{feature}` 短标识（用 title，不用目录路径），同名 Workspace 歧义展开各自完整路径、人选择后才执行；单条与批量都写同一份批次记录（24 小时过期、可撤销）。领域主责不再有 run 入口。
- **领域主责**：绑定 Workspace 的会话。负责初始化、任务拆分、验收标准和 Context 权威，并可读状态、报 bug、评审；它不产生 run 授权、不派 Worker、不做集成。run 授权只来自总控 Session，执行由编排者负责，该 feature 的整体 review 由 Host 硬检查（见 [运行编排](detail/runs.md) 的「整体 review 与收尾」）。
- **面板按会话角色分五套视图**：总控 / 领域主责 / 编排者 / Worker / 其它，每套只渲染该角色能用的区块；编排者与 Worker 不读 `need-you`、不给写入口。「待你处理」按角色分级：总控按 Workspace 分组、每组一个「打开领域主责」入口（该 ws 无领域主责时标「暂无领域主责」并指向 Workspace 入口，不自动创建）；领域主责只读本 Workspace、按 feature 分组，行内给票号 + 一句文字指引，不渲染指向自己的跳转；排序为组间按名称、组内派生行优先，只显示非空组。Host 行上带可选 `rowKind`（`derived` / `ticket`）与 `hint`，Client 优先用它们、旧 Host 缺失时按 id 前缀兜底。
- **总控 Workspace 区是单入口**：一个 Workspace 路径 + 可选标题；Host 判别形态后只呈现该形态需要的输入（`empty` 新建 / `v2` 复用或二选一领域主责 / `v1` 迁移并预览识别行 / 其它形态给拒绝理由），领域主责与普通会话看不到。
- **需求归档独立成区**：归档控件在独立的 `data-feature-archive-section`，只对 `stage=done` 的 feature 提供归档 / 恢复；总控与领域主责各有只读摘要。
- **Worker**：一次临时 subagent 执行。只拿 Task Packet 和分配的上下文，返回结构化 Report，没有长期身份或语义记忆。
- **subagent label 与层级**：DSH 自带「子智能体」分栏不改。编排者的 `startActivation` label 是 `编排者 · <feature>` / `Orchestrator · <feature>`（跟随 Host 语言），Worker 是 `Worker · <taskId>`；spawn `name` 分别以 `orchestrator-` / `worker-` 开头，使 `path` 与悬停「来自：…」显示层级。
- **仓库接入**：绑定 Workspace 的领域主责可在面板的批量表单或 `superagent_workspace` 的 `add-repositories` action 一次提交多行（类型 `dev` / `contract` / `reference`、URL 或本地路径、分支、slot）；Host 把每个来源 `git clone` 到 Workspace 根目录下的 `<slot>` 并追加 `WORKSPACE.md` 仓库表，`真实仓库` 记来源、`分支` 记检出分支、`目录` 等于 slot。slot 省略取仓库名（重名追加 `-2`），分支省略用来源默认分支。任一行拉取失败整体回滚：不写表，本次已克隆的目录全部删除；成功后才原子写表。凭据沿用本机 git，插件不存 token。详见 [仓库与主干](detail/repos.md)。
- **迁移预览后可落地（05）**：`migrate` 预览成功后给「确认迁移」（`data-workspace-migrate-apply`），带 `confirmed` 与预览返回的 `approvalToken`；目标路径或标题一改 token 作废、按钮禁用并要求重新预览；面板只调 Host，不写 `planningSessionId`、不自行改绑定。
- **迁移分支只有一个来源（07）**：预览行 / `git clone --branch` / `WORKSPACE.md` 表格三处必须一致；`integrationBranch` 与工作树分支不同时预览要显式说明；克隆后断言 HEAD，写表前再校验，不一致整体回滚。
- **不可调度只给一个原因（08）**：面板与总控共用同一判定，输出「可调度」或「不可调度 + 点名原因」（缺 `spec.md` / 没有票 / 票不合规（缺 `Docs domain`、`Execution` 非法）/ 都在跑）并给下一步；新建与迁移两种现场一致。
- **环境仓库行**：DSH 会话面板的「环境」分栏由本插件注册 `conversation.session.panel.environment.row` 三组行：开发仓库（各自分支与干净/脏）、契约仓库（`WORKSPACE.md` 仓库表记录的契约 tag 与其 commit）、参考仓库（只列名字）；仓库表 v2 以 `<!-- workbench-repo-table: v2 -->` 标记并新增 `类型` / `契约 tag` 列，类型列缺失或空单元格按 `dev`，非法类型值报清晰错误，旧四列无标记表按 `dev` 兼容读（无需迁移）；扩展表缺标记 / 标记不符时仍可读但写入会警告并停止，不静默丢列；无仓库表 / 未知 Workspace 返回空且不渲染行；不修改 forge 的检出 / 本地变更 / 连接行。契约 tag 只显示最新 tag 与对应 commit，不 fetch，也不比较是否落后主干；详见 [客户端与面板](detail/client.md)。
- **契约 tag 校验 + need_you**：仓库表 `type: contract` 的每个行各自记一个 `契约 tag`，一个需求的 Task Packet 可引用其中若干（被引用资源带 `contractTag`，markdown 写 `Contract tag: <tag>`，`contracts.md` 列出）；`superagent_contract_tag`（`list` / `set` / `tag`）：`list` 只读列出契约仓已记录的 tag、是否存在及其已有本地 tag 列表（不 fetch）；`set` 把人工填写或从列表选出的 tag 写进该行的 `契约 tag` 单元格（写前校验该本地 tag 存在，缺失则拒绝且不改表；守卫拒绝被外部改过的表；`set` 不创建 tag）；`tag` 在人工审核并合并契约 PR 后按 06 主干判定（remote HEAD 记录 + `main` / `master` 保留字）校验该行 `分支` 的合并结果已进入主干（默认先 `git fetch` 刷新 remote-tracking ref），在主干提交上创建人给名（或从已有 tag 选名）的 annotated tag 并把 tag 写进该行 `契约 tag`——只新增 tag 引用，不合并主干、不 push 分支、不改主干提交内容、绝不移动已有 tag；未合并 / 非主干 / 名字非法 / 已指向别处均以可读错误拒绝且不建 tag。`superagent_task_packet` 校验与 `superagent_run` 的 `start` 预检（在取租约 / 写 run record 前）以 `refs/tags/<tag>^{commit}` 校验引用的契约 tag；缺失或不存在时以 `contract-tag-missing` 拒绝（不启动 run、不写无效的 Task Packet 引用、不派发 Worker），并派生 `contract-tag-missing:<feature>` 的 need_you 行（`stage: person`、`waitsFor: blocked`、`execution: failed`），逐条写明哪个契约仓缺哪个 tag；补齐或换成存在 tag 后同一张 grant 可再 `start`，成功 start 清除该行。详见 [仓库与主干](detail/repos.md)。
- **运行活动分栏**：DSH 会话面板的 `superagent.run` 活动（`ctx.sessionPanelActivities.register`，order 190，位于「子智能体」200 之前，挂在会话岛上并显示运行中 run 数）按 run 聚合：一条 run 一行（feature、编排者、DSH 七态、相对时间），展开是该 run 的票（票号 + 过长省略的标题 + 状态图标，28px 行高，不显示 Worker 名）。状态映射和票计数只消费共享 feature-state 投影（`stage` / `flags` / `counts`，同一份也供 `superagent_status`、`action=state` 与选项列表使用），不另数票；`waiting-integration` 显示 `progress.pending` 对上的队列请求 kind、task 与自 `startedAt` 起的「已运行 Ns」（每秒刷新），`waiting-review` 显示等整体验收，挂起时绝不显示为 done；run 失败停住是 `failed`，人停是 `canceled`。`observe` 只在被订阅时经只读 `activity` action 读取、取消订阅即停止、不写状态；只列本会话在绑定 Workspace 的 run。停止复用 `superagent-run` 的 stop（软停 / 硬停，二次确认）。详见 [客户端与面板](detail/client.md)。
- **人**：决定最终 PR 与合并；授予或撤销总控 run 权限、授权批次；需要接管 Workspace 或改变授权时由人操作。

## 设计原则

追求用更少的 token 完成更多、更精准的任务（token 有效比）；superagent 工作台是实现手段，不是目标。上下文、brief、Task Packet、Worker 输入只带必要信息，新功能的设计和验收都要过这一条。

## 能力

按六个领域拆分，修改时只改对应领域的中英两份文件；跨域通识仍留在本页。域顺序沿用 spec 的六域定义。

| 域 | 覆盖章节 | 中文 | English |
| --- | --- | --- | --- |
| `runs` | `/workspace-dispatch` 入口与 run 编排、柔和停与硬停、编排者会话与 run grant、恢复、整体 review 与收尾 | [运行编排](detail/runs.md) | [Run orchestration](detail/runs.en.md) |
| `tasks` | 初始化、需求 Grill、本地工作流、Bug 反馈、上下文、Task 与 Worker | [任务与工作流](detail/tasks.md) | [Tasks and workflow](detail/tasks.en.md) |
| `portfolio` | 总控会话与跨 Workspace 调度、批次授权与批次记录、总控 run 权限、编排者上报与自动推进 | [总控与批次](detail/portfolio.md) | [Portfolio and batches](detail/portfolio.en.md) |
| `verify` | 集成与清理（含集成后验证） | [验证与集成](detail/verify.md) | [Verification and integration](detail/verify.en.md) |
| `repos` | 仓库表、主干边界 | [仓库与主干](detail/repos.md) | [Repositories and trunk](detail/repos.en.md) |
| `client` | Workspace 入口与面板 | [客户端与面板](detail/client.md) | [Client and panel](detail/client.en.md) |

## 工具与 skill

| 名称 | 作用 |
| --- | --- |
| `superagent_workspace` | 列出、检查、创建、导入、进入、释放 Workspace；`add-repositories` 批量接入仓库（类型 / URL 或本地路径 / 分支 / slot，整体回滚） |
| `superagent_init` | 初始化状态查询、范围选择后的执行（`execute`）、范围 3 侦察（`recon`） |
| `superagent_context` | 领域主责向 `docs/notes/context.md` 追加记录并标记取代（Worker 禁用） |
| `superagent_context_brief` | 只读，按需获取同一规则生成的 context brief（Worker 禁用） |
| `superagent_task` | 读取 Task、就绪 frontier、待你处理（`need_you`，只读返回全部 person 阶段票）、列相近 bug 票并建本地 bug 票、改执行状态、追加 Report（可带结构化 `needs`）、预览/导入外部 issue（`import_issue_preview` / `import_issue_apply`）、推送 bug 票到外部 issue（`push_issue`）、集成（`integrate`） |
| `superagent_task_packet` | 校验并生成五块 Task Packet（不启动 Worker） |
| `superagent_worker` | 按 Task Packet 启动临时 Worker，接收并回写 Report；仅绑定 grant 的编排者可调用 |
| `superagent_run` | 启动（`start`，由绑定 grant 的编排者调用）、委派（`delegate`，总控）、停止（`stop`，柔和/硬）或查询一次确定性的 run 循环；main 路径（delegate / 非编排者 start）只接受总控 Session；`issue` 不再自行授权（单条与批量都走 `/workspace-dispatch` 与批次记录） |
| `superagent_portfolio` | 仅常驻总控会话可用的跨 Workspace 调度：`workspaces`、`dispatch_options`（只读列出已知需求 / 解析 `{workspaceTitle}.{feature}` 短标识并展开歧义候选的完整路径）、`need_you`、`status`、`authority_status`（读持久 run 权限）、`delegate`（带显式 `workspace` root 与 `(workspace, feature)`；依据为 run 权限 ∪ 批次授权），以及批次 `batch_authorize` / `batch_status` / `batch_open` / `batch_revoke` / `batch_advance` |
| `superagent_recover` | Host 重启/插件重载后的中断任务恢复 |
| `superagent_review` | 整体 review 的状态查询、记录、只读辅助审阅，以及人显式授权后关闭外部 issue（`close_issues`） |
| `superagent_repository` | 移除一个仓库 worktree：开发仓 / 契约仓 / 参考仓同一套护栏——有 running / review 的 Task 引用它，或 worktree 有未提交改动，就拒绝并保留现场；允许时删除 worktree 并只移除 `WORKSPACE.md` 对应表行；与面板 `superagent-workspace` 的 `remove-repository` action 共用同一 Host 操作 |
| `superagent_git` | 主干边界内的 push / PR / merge：`status` 只读返回各仓库槽位的主干（remote HEAD 记录 + `main`/`master` 保留字）与已分配分支；`push` push 已分配分支；`create_pr` 创建 PR（目标可为任意分支，包括 `main`）；`merge` 把中间分支合进自己的 feat 分支。任何推进主干的动作都以 `trunk-advance-forbidden` 拒绝 |
| `superagent_contract_tag` | 契约仓 tag：`list` 只读列出类型 `contract` 的仓库、已记录 tag 与已有本地 tag 列表（不 fetch）；`set` 把人工填写或从列表选出的 tag 写进 `WORKSPACE.md` 的 `契约 tag` 单元格，写前校验该 tag 在契约仓本地存在，缺失则拒绝且不改表；`tag` 在人工合并契约 PR 后按 06 主干边界校验合并结果，在主干提交上创建人给名或从已有 tag 选名的 tag 并记录进仓库表——只新建 tag 引用，不合并主干、不 push 分支、不改主干提交、不移动已有 tag；仅绑定 Workspace 的领域主责可调用 |
| `workspace-init` skill | 初始化流程；人和模型都可调用 |
| `workspace-grill-with-docs` skill | spec 前的可选需求 Grill；仅人可调用 |
| `workspace-dispatch` skill | 总控会话里的人类统一调度入口：不带参数用 `ask_user_question` 多选卡列出已知 Workspace 与需求（选 1 个 = 单条，多个 = 批次）；带参数解析 `{workspaceTitle}.{feature}` 短标识（用 title，不用目录路径）；同名 Workspace 歧义展开完整路径、人选择后才执行；单条与批量都写批次记录（24 小时过期、可撤销）；仅人可调用 |
| `workspace-to-spec` skill | 从现有对话/文档/grill 结论整理一个 feature 的 spec；仅人可调用 |
| `workspace-to-tickets` skill | 先给方案再写本地 `.scratch` Task 票；仅人可调用 |
| `workspace-report-bug` skill | 把人类报告的 bug 写成带 `Kind: bug` / `Regression of` 的本地 fix Task 票；人显式要求时用 `import_issue_preview` / `import_issue_apply` 只读预览并在人确认后导入外部 issue 或记录 wontfix，或用 `push_issue` 推送并回写 `External`；仅人可调用 |

所有工具带 `superagent_` 前缀。领域主责可用的插件工具保留定义与观察权：建票、改验收标准、写 Context 权威、读状态、报 bug 与评审；`superagent_run` 的 issue / delegate / 非编排者 start 被拒为 `controller-authorization-required`，`superagent_worker` 被拒为 `PLANNING_WORKER_FORBIDDEN`。唯一的总控会话只拿到 `superagent_portfolio` 与只读工具（`read`/`glob`/`grep`/`ask_user_question`——后者只问人不改状态），不绑定 Workspace；绑定 grant 的编排者子 Agent 会话只拿到白名单工具（`superagent_run`/`superagent_task`/`superagent_task_packet`/`superagent_worker`/`superagent_review` 与只读），可派 Worker、集成并做该 feature 整体 review 的 `status` / `record`（不含 `findingTasks`）/ `auxiliary`（调度属于总控），其余定义权动作被显式拒绝；它没有发消息工具，终态上报写在 final answer。Worker 被显式拒绝或从工具列表中移除。

## 数据与状态

- 插件自有状态在 `$DSH_HOME/data/dsh-superagent-workbench/`（Workspace 绑定与初始化状态、run 状态 `runs.json`、run grant `run-grants.json`、编排者失败行 `orchestrator-failures.json`、review 状态、串行集成队列 `integration-queue.json`、总控身份 `portfolio-controller.json`、批次授权 `batches.json`、总控 run 权限 `portfolio-run-authority.json`），用串行化 + 临时文件 rename 原子写入。
- Workspace 内的文档、票、`docs/notes/context.md` 是共同事实；插件状态与文件冲突时报告，以文件为准。
- 不读取、不迁移旧插件状态；两个插件可以同时安装，互不协调所有权。

## 权限与安全边界

- 领域主责绑定是所有权变更：进入已绑定 Workspace 需要人类在面板显式接管，Agent 工具只能返回 `user-action-required`。
- Worker 继承领域主责的 DSH 权限/审批策略，不能提权；插件不宣称在 `danger-full-access` 下存在 OS 级隔离。
- Worker 工具/skill 由 Task Packet 限制；Report 以最终 assistant 消息中的一个 JSON 对象提交；Worker 不能写票或 Context。
- 编排者权限是角色白名单（run/task/task_packet/worker/review + 只读；不含发消息工具）：可用 `superagent_review` 的 `status` / `record`（不含 `findingTasks`）/ `auxiliary` 做该 feature 的整体 review；不能建票、改验收、写 Context 权威、关闭外部 issue 或改权限边界；越权调用有稳定错误码；编排者的 Workspace 校验走 grant 的根路径而不是它自己的绑定。
- 总控权限是更窄的角色白名单（`superagent_portfolio` + 只读）：可跨 Workspace 读 `need_you` / run 状态，读持久 run 权限（`authority_status`），并以显式 `workspace` root 为 `(workspace, feature)` delegate。开工依据是**持久 run 权限范围 ∪ 已授权批次仍 `pending` 的条目**：范围内无需批次，范围外仍须批次，两者都不命中以 `batch-item-not-authorized` 拒绝；run 权限不过期、可撤销，撤销只挡新开工、在跑的 run 继续。它不能授予 / 扩大 / 撤销 run 权限，不能建票、改验收/权限边界、写 Context 权威，越权调用返回 `PORTFOLIO_CONTROLLER_TOOL_NOT_ALLOWED` / `PORTFOLIO_CONTROLLER_ACTION_FORBIDDEN`；它不绑定任何 Workspace，显式 root 查插件自己的 Workspace 记录，不读 cwd。
- 集成前按实际变更路径校验 Task Packet 分配范围；范围外提交不得集成。
- 代码外部动作按主干边界执行：`superagent_git` 可 push 已分配分支、创建 PR（目标可为任意分支，包括 `main` / `master`），可把中间分支合进自己的 feat 分支；任何会让主干前进的动作（merge / rebase / cherry-pick 到主干，或直接 push 到主干）都以 `trunk-advance-forbidden` 拒绝。主干 = 仓库 remote HEAD 记录的分支 + 保留字 `main` / `master`；在主干上打 tag 不算推进内容。主干合并、最终 PR 审核与发布始终由人决定。外部 issue 写入仍只有人显式触发的 bug 票推送；导入只 GET 读取外部 issue，绝不改标签/评论/指派/状态。

## Host 配置要求

run 的编排者位于 delegation depth 1 并要派 Worker（depth 2），所以 Host profile 必须设置 `subagent.maxDepth` 至少为 2（DSH 默认 1）。在 profile 的 `cordis.patch.yml` 中：

```yaml
- id: subagent
  config:
    maxDepth: 2
```

插件遵守 Host 的深度与容量策略，不会自行提高。深度不足时 `superagent_run action delegate` 返回稳定、可读的 `subagent-depth-insufficient`（含当前 `subagent.maxDepth` 值与至少 2 的要求），并落一条 `launch-failed` 的 need-you 行；不签发 grant、不启动任何子会话。Worker 若还要派生辅助 subagent 同样需要这个 ≥ 2 的设置。

`worker.maxConcurrent`（默认 3，正整数）、`worker.globalMaxConcurrent`（默认 6，正整数；跨所有 run 的 Worker 总数上限，含直接 `superagent_worker` 派发，超过时排队并由 run 的 `waitReason` / `warnings` 给出可读等待原因）、`git.timeoutMs`（默认 120000，最低 5000）、`git.concurrency`（默认 4，上限 32）、`run.heartbeatIntervalMs`（默认 10000，最低 100）、`run.heartbeatTimeoutMs`（默认 30000，最低 200，必须大于心跳间隔）由插件 Config 校验，非法配置在加载时失败。500 token brief、10 分钟提问等待、最多一次自动重规划是固定约束，不暴露为配置。

集成后验证来自插件 Config 的 `verify`：`timing` 为 `each`（默认）或 `closeout`（非法值在加载时失败），`repos` 按仓库槽位映射 `{ command, timeoutMs }`（`timeoutMs` 默认 600000）。例如：

```yaml
verify:
  timing: each
  repos:
    repo-a:
      command: mise exec -- pnpm check
      timeoutMs: 600000
```

未配置的槽位不运行；显式配置但 `command` 为空或 `timeoutMs` 非正数会在验证时报可读错误。`verify` 不从 Task Packet 的自由文本 `testEnvironment` 推断。`testEnvironment` 只描述相关测试的环境或命令，不是全量验证命令；旧票面或 plan 里仍写 `pnpm check` 通过时，Task Packet 的 Delivery contract 明确那属于集成后 Host 闸门的要求，Worker 只跑相关测试 + build/typecheck。

## 已知限制

- 集成队列按资源分两条串行车道（portfolio-control/10）：**集成车道**（建 task worktree → merge）与**验证车道**（集成后验证 / 重跑 / closeout）。某票在验证时下一票仍可建 worktree 并开工；同一 Workspace 的验证仍串行，验证闸门判定不变（含 `headBefore`/`headAfter`/`superseded`）。
- 重派与集成都经集成队列异步进行：没有 in-flight Worker、只剩队列请求时，编排者同一次 `superagent_run start` 调用阻塞在 `waiting-integration`（run 记录仍持久化为 `waiting-integration`），直到某个队列请求终态再继续；turn 不结束，DSH「子智能体」栏显示 running。等待可被 stop 打断、被 abort 回到可恢复的 `waiting-integration`；Host 重启扫描对有未决请求的 run 续等、否则补发 wake（见 [验证与集成](detail/verify.md) 的 environment-panel/12 决定）。领域主责没有直连 `start` 的路径，所有 start 都来自绑定 grant 的编排者。并发上限、重复与重试次数仍被约束。
- 冲突 / 竞态 / 评审收敛三条出口（agent-robustness/24–26）：① 集成因 merge 冲突失败记 `blockedCause: integration-conflict`，冲突解完后领域主责用 `requeue_integration` 声明已解、票回待集成（未声明前不算 run 入口）；② 集成后验证开始时记需求工作树 HEAD，结束时若被别的 feature 推进则记 `superseded` 并重排一次，不判 `failed`，信息里写明 HEAD 从 → 到；③ 记录整体评审 `pass` 时把仍停在 `verification-failed` / review-findings `needs-decision` / `dispatch-failed` 的 run 收敛为终态并清派生 `need_you` 行（留痕），评审记 `findings` 时不得收敛。
- DSH subagent 容量在启动时采样一次，之后由 Host 准入控制。
- Task Packet 在 run 与 Worker 派发两处各校验一次。
- 只读辅助 review 审阅者没有 shell/git，不能运行 `git diff`；需要看 diff 时由领域主责或编排者自己 review。
- 预 PR 的 review 文件不自动迁移到 PR 目录，由人在建 PR 后迁移。
- 活动租约的持有者活跃判定用本 Host 的 `ctx.agents` 注册表；跨进程同时运行两个 Host 不在本插件的并发模型内（持久租约与心跳会记录 stale 原因，但不提供跨进程的分布式锁）。
- 集成本身只做本地 merge；push / PR / 合并到自己的 feat 分支是领域主责显式调用的独立 `superagent_git` 能力，主干推进一律被拒，主干合并与最终 PR 审核始终由人决定。
- 需求 Grill 在全局 `grilling` / `domain-modeling` 任一不可用时，缺失部分使用插件内嵌的精简 fallback；fallback 与全局 skill 的同步更新留待后续。
- 需求 Grill 的提问卡片依赖当前 Session 中可用的 DSH `ask_user_question` 工具；不可用时会回退到原有文字提问协议，不另建问题 UI。
- 可衡量的 token 有效比指标尚未实现，当前只靠设计约束（文档只读一次、输入只带必要信息、不保存问答等）。
- 工具/skill 描述的语言在插件加载时确定，切换 DSH 语言后需重启 DSH；Host 描述只认 DSH 已保存的 `locale.preference`，未保存时回退英文；skill 正文、工具结果/错误与非面板 Host 错误仍为英文。
- 只读远程通道依赖 profile 提供 `webServer` 且已注册该路由；Client 只在 HTTP(S) origin 或 DSH Desktop 应用 origin `dsh-app://app` 上使用该路由（Desktop 经 `dsh-app` 协议桥）。`webServer` 不可用、旧 Host 未提供路由、传输失败或页面 origin 不受支持（如 `file:`、`data:`）时，Client 回退到 `superagent-workspace` 会话命令，此时只读 `overview` / `init-status` / `need-you` 仍会出现在会话时间线。写操作与 `init-claim`/`init-select` 无论是否启用远程通道都仍会留下命令记录。全局 Workspace 列表仍对所有 Session 可见，未按当前 Session 作用域过滤。环境仓库行用的 `repositories` 与运行活动分栏用的 `activity` 只走这条只读路由，没有 `superagent-workspace` 命令回退：路由不可用或页面 origin 不受支持时不渲染仓库行 / 活动分栏。
- **归档不能清理 subagent 列表**：`archiveSession` 对 subagent 只做 `installSubagentArchiveAdmission`（`dsh-subagent/src/archive-admission.ts`）登记的三件事：检查该会话下仍在运行的活跃 subagent、归档时取消它们、阻止已归档祖先下的后续模型步骤；它**不移除** `subagentCatalog` 条目（catalog 是父级拥有的投影，与归档集合是两套），所以归档清理不了子智能体列表。每个 subagent 都是持久 session log，DSH 不会自动清理：`listDescendants()` 递归发现历史成员，`maxActiveSubagents`（默认 8）只限同时在线的容量，不限累计历史；这是已知边界，不是缺陷。列表长度由本插件的「运行」活动分栏按 run 聚合（一条 run 一行，项数不随 Worker 数增长）与 DSH 自带的分栏折叠兜底：全部活动分栏合计超过 10 项时按被折叠项总权重从低到高折叠，每栏保留最多 4 条活跃项，并提供展开 / 收起。本插件不实现任何归档 / 清理逻辑，也不改 `subagentCatalog`。
- **「子智能体」栏的完成态不可改**：DSH「子智能体」栏的 activation `label` 是创建时固定的 durable creation label（`dsh-subagent/src/projection-types.ts`）；结束态由 DSH 按 **Session turn 是否结束** 推导，插件改不了。`waiting-integration` 时 `superagent_run start` 在同一次调用里阻塞等队列、turn 不结束（见 [验证与集成](detail/verify.md)），所以这一栏在该阶段显示 running；`waiting-review` 时 Host 把评审提示 steer 进仍在运行的同一个 turn（同一次 start 的下一个 step 就能看到），turn 也不结束，这一栏同样显示 running。只有编排者忽略提示结束 turn 后 run 仍是 `waiting-review` 时，Host 才补发 `SUPERAGENT_REVIEW_REQUIRED` 的 post-turn fallback，在它唤醒前这一栏可能短暂显示「完成」。判断 run 的真实状态请看本插件的「运行」活动分栏（两种等待都明确显示，绝不显示 done），不要只看「子智能体」栏的完成态。
