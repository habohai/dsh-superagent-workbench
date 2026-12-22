# Superagent 工作台 — 任务与工作流

[English](tasks.en.md) | 中文

返回 [DETAIL 索引](../DETAIL.md)。本文件只覆盖「初始化、需求 Grill、本地工作流、Bug 反馈、上下文、Task 与 Worker」；跨域通识（工具与 skill、数据与状态、权限与安全边界、Host 配置要求、已知限制）见索引页。

### 初始化（`workspace-init`）

四类范围固定、无默认值；面板固定表单、`superagent_init` 工具和 `/workspace-init` skill 共用同一 Host 操作。

| 范围 | 内容 |
| --- | --- |
| 1 | 固定五个人答槽位（原型、前后端测试环境、账号来源、约定与禁忌）+ 启动命令探测确认，补齐 `AGENTS.md` |
| 2 | 在范围 1 基础上，仅缺失时起草 `docs/prd.md` / `docs/design.md`，未知项标待补 |
| 3 | 只读现有仓库与文档，写一份带日期、不覆盖同名的现状笔记 |
| 4 | 不初始化，只记录选择状态 |

- 固定问题只由插件工具在 Agent 回合内发起，模型不能自拟问题或默认填写范围。
- 只填空槽或仍含待补标记的槽位；已有值不覆盖；删除槽位标记视为人接管。
- 范围 2 的需求来源只从表单/持久化状态带入，空值标为待补，不让模型生成或覆盖。
- 每次范围 1/2/3 完成都经共享写入器追加一条初始化 Context record；范围 4 不写文件、不写记录。
- 新 Workspace 的提示最多自动展示一次：跳过、关闭、超时都记为已展示；之后只能手动重新打开。
- 初始化状态保存在插件自有数据中，并与最近初始化 Context record 比对；冲突时报告，以工作区文件为事实。

### 需求 Grill（`workspace-grill-with-docs`）

- 可选、仅人触发：spec 前由人显式 `/workspace-grill-with-docs` 启动；不做强制闸门，不拦 `/workspace-dispatch`，模型与 Worker 都不能调用。
- 运行在绑定 Workspace 的领域主责；未绑定即停止并提示从面板进入。一次只处理一个 feature：唯一自动定位、多个列出供人选择、没有就问 feature 名；结束时创建缺失的 `spec.md` 骨架（`Status: draft`，不改已有 Status）。
- 先读 `AGENTS.md`、`WORKSPACE.md`、`GLOSSARY.md`、`docs/prd.md`、`docs/design.md`、`docs/notes/context.md`、`docs/adr/*`，已有 spec 与票按需读；文档只读一次，提问引用章节不复述原文；代码事实按需派 subagent 查。
- 复用全局 `grilling` 与 `domain-modeling`；任一不可用时，缺失部分按内嵌精简 fallback 执行：设计树、逐轮 frontier、每题附推荐答案、frontier 为空才结束；术语看 `GLOSSARY.md`，必要时提议 ADR。
- 人对人的问题一次一个：feature 选择、feature 命名和每道 grill 问题都通过 DSH 原生 `ask_user_question` 卡片提问，一次调用只带一个问题；卡片带清晰 header，推荐答案放第一项并标 `(Recommended)`/`（推荐）`，有意义的备选附 tradeoff 说明。卡片返回的 `selected`/自定义回答才是人的回答，跳过（`selected` 为空且无 `custom`）或 pending 不算确认。全局 `grilling` 的纯文字 Q1/Q2 格式与此冲突时，以本 skill 的卡片规则为准；`ask_user_question` 不可用时回退原有的文字提问协议。subagent 只并发互不依赖的问题，回答只是事实或意见，写入 Context 只能是 `agent-inferred` + `pending`，人的回答才是 `human-confirmed`。
- 未决题生命周期：跳过或 timed pending 当下就把问题与未决原因（skipped，或尚未回答的 timed pending）写进 `spec.md` 的 `## 未决问题`，只写问题与原因，不写选项、推荐或问答过程，也不写成已确认的 Context record。不立刻重问，继续其余互不依赖的 frontier（依赖它的分支继续等待）；收尾前把仍未决的题各再问一次，仍无答案则保留；下次显式 `/workspace-grill-with-docs` 先复问这些题，回答后把决定写入「决策 / 非目标」并移除该项。默认 blocking 模式不产生 pending，只有 timed preset 会；pending 不是答案、原卡仍可回答，迟到回答按答案结算，到收尾仍未回答按未决处理。还有未决题时不宣称达成共识。
- 每轮人确认后立即把决定追加到 `spec.md` 的「决策 / 非目标」，并把当轮确认的冲突追加到「对既有文档的影响」（冲突对象、判断与修改建议）；结束时通过 `superagent_context` 记录影响执行的 `human-confirmed` 决定并提示下一步；不自动改 `docs/prd.md` / `docs/design.md`，GLOSSARY/ADR 按 domain-modeling 即时更新。
- 不保存问答过程、不建 `grill.md`；与初始化范围 2 相互独立，不改初始化、`/workspace-dispatch` 或旧插件；结束时提示下一步：用 `/workspace-to-spec` 整理 spec，再用 `/workspace-to-tickets` 拆票，然后把开工交给总控（run 授权只来自总控，领域主责不能触发 run）。

### 本地工作流（`workspace-to-spec` / `workspace-to-tickets`）与 `/workspace-dispatch`

- 这些 skill 由插件自带、仅人类可调用（`userInvocable: true`、`modelInvocable: false`），并加入 Worker 的插件 skill 禁用列表（`/workspace-dispatch` 的 skill 也在此列）；provider 保持 `dsh-superagent-workbench`，描述随 `localizeHostText` 走中英文。插件不注册外部短名，也不需要安装 Matt Pocock skills；全局 `grilling` / `domain-modeling` 仍可选复用。
- `workspace-to-spec`：选择一个 feature（唯一自动定位，多个列给人选，没有则问名并建目录/spec 骨架），只综合当前对话、工作区文档、已有 `spec.md` / tickets 和 grill 结论；补全缺失的 Problem Statement、Solution、User Stories、Implementation Decisions、Testing Decisions、Out of Scope、Further Notes。保留已有「决策 / 非目标」「对既有文档的影响」「未决问题」及已确认决定，只补缺失不覆盖；无法从现有材料得出的事实标 `待补`/未决，不编造、不把未确认推荐写成决定、不自动改 `docs/prd.md` / `docs/design.md`；不重新访谈（除 feature 选择外不发 `ask_user_question`）、不存问答过程、不建 `grill.md`；结束时提示 spec 路径与下一步 `workspace-to-tickets`。补全 spec 后还从现有 spec 与票生成 `.scratch/<feature>/AGENTS.md` 短初稿（约 ≤2KB：目标一句、已确认决策/非目标、关键路径 spec / issues / context、当前状态、验证要求；细节用链接；无依据写 `待补`；无 spec 的 feature 从现有票摘要生成）；已存在的文件（手写或之前生成的）绝不自动覆盖，重生成必须由人显式确认。
- `workspace-to-tickets`：读 spec 与现有 tickets；spec 缺失即停止并提示先 `workspace-to-spec`。拆票前先展示方案——每张票的标题、`Blocked by`、交付范围、切片粒度——经人明确确认或调整后才写本地文件，不直接落盘；切成可端到端验证的垂直小切片，按依赖上游编号并保留 `Blocked by`。一票一文件写 `.scratch/<feature>/issues/NN-*.md`，用插件 Task 票格式（What to build / Docs domain / Blocked by / Status / 可勾选验收），票头必须带 `**Docs domain:** <domain>[, <domain>...]`，取值限 `runs` / `tasks` / `portfolio` / `verify` / `repos` / `client` 这六个域，跨域票逗号分隔列出全部域，缺该字段应报错而不是猜；不创建/关闭父 issue、不建 Task worktree、不派 Worker、不启动 run；写出的新票缺 `**Execution:**` 字段，按 `draft` 读取，不直接进入就绪前沿，而且领域主责自建的票不会自动定稿：写完先留 `draft`，先问用户这些票是否可以定稿开跑，只有用户明确说「可以」之后才用 `superagent_task` 的 `set_execution` 把 `draft` 定稿为 `pending`；此前的拆票确认、`/workspace-dispatch` 勾选（draft 票在 dispatch 里选不到）、沉默或跳过都不算同意。只有全部定稿后才提示 `/workspace-dispatch`（到总控会话里调用）。
- 验证验收模板（两层验证）：票面验收只要求「与本次改动相关的测试 + build/typecheck」，不写全量 `pnpm check`（全量由集成后 Host 按 `verify` Config 运行）。`workspace-to-tickets` 写完票前自检，仍是旧模板的「pnpm check 通过」就改写成两层形式；已存在的票不改验收文本。run 循环在 delegate 的 plan acceptance 里把旧票面的全量验收项改写成两层表述，`testEnvironment` 只写相关测试的环境/命令（不写 `mise exec -- pnpm check`）。`workspace-to-spec` 的 Testing Decisions 同样写两层，不只写 `pnpm check` 通过。
- `workspace-to-tickets` 本身只看本地文件：不调用 Gitee API、不创建 Gitee 工作项/PR、不读写外部 issue tracker、不需要 Gitee 凭据；本地 `.scratch` 是唯一 tracker。
- `/workspace-dispatch` 是唯一的人类调度入口（总控会话里显式调用；`/workspace-implement-spec`、`/workspace-run`、`/workspace-batch` 已删除、旧名不再注册）。不带参数时总控先用只读 `dispatch_options` 列出已知 Workspace 与需求，再用一张 `ask_user_question` 多选卡（`multi_select: true`）让人选：选 1 个 = 单条批次，选多个 = 批次；带参数时解析 `{workspaceTitle}.{feature}` 短标识（用 title，不用目录路径）；同名 Workspace 歧义展开各自完整路径、人选择后才执行。单条与批量都写批次记录（24 小时过期、可撤销）。run 授权只来自总控：总控凭 run 权限或已授权批次，经 `superagent_portfolio` 的 `delegate` / `batch_open` 开工；领域主责调用 `superagent_run` 会被拒为 `controller-authorization-required`。
- spec 的 `## 未决问题` 非空时，`workspace-to-tickets` 先列出每条未决项及其影响范围，由人明确确认后才继续（也可拒绝或先回 `workspace-grill-with-docs`）；这不是硬闸门，不宣称达成共识，也不在本 feature 里结算或移除未决项。

### Bug 反馈（`workspace-report-bug`）

- 仅人类可调用（`userInvocable: true`、`modelInvocable: false`），并加入 Worker 的插件 skill 禁用列表；provider 保持 `dsh-superagent-workbench`，描述随 `localizeHostText` 走中英文。模型和 Worker 都不能自建 bug 票。
- 一次只处理一个 feature，票写入 `.scratch/<feature>/issues/NN-*.md`；票头带 `**Kind:** bug` 与 `**Regression of:** <feature>/<NN>`。`Regression of` 指向的 Task 必须存在且 `execution` 为 `done`，否则 Host 拒绝并说明原因；追溯不到时允许显式「无」，但必须同时记录发现来源（谁、何时、何处）。
- 票内记录现象、复现步骤、期望与实际、原 Task；新票固定 `Status: ready-for-agent`、`Blocked by` 为空，初始执行态为 `draft`：不直接进入可派发前沿，也不会自动定稿；领域主责先问用户这张票是否可以定稿开跑，用户明确说「可以」之后才用 `superagent_task` 的 `set_execution` 把它定稿为 `pending`。原 `done` Task 状态不变，不重开、不改写。
- 建票前用 `superagent_task` 的 `bug_matches` 列相近票：同 feature 且 `Regression of` 相同的票优先，其次按标题/现象文本相似度；只提示，由人决定新建还是追加，不阻断建票。
- skill 资产内置插件自己的精简诊断协议：复现（最小化步骤）→ 定位层级（配置/契约/实现/环境）→ 根因假设 → 最小验证 → 定修复范围。诊断不是硬闸门，不依赖也不引用外部诊断 skill；结论写进票，供后续 fix Task 共用。
- fix Task 的 Task Packet 对 `Kind: bug` 票自动附带同一份诊断协议（含协议引用与五步）与显式回归验证要求：done Report 的 `verification` 必须同时有 `reproduction:`（复现步骤与修复前结果）和 `post-fix:`（同一复现步骤修复后的结果）两条。集成在合并前校验，缺任一条即拒绝并逐条说明缺什么，保留 task worktree/task branch 与票面现场；`set_execution done` 同样拒绝。普通 Task 的 Packet 与执行状态机不变。
- 默认只在本地建票：不写 `docs/bugs/`，建票时不调用任何外部 tracker。人显式要求推送时，领域主责调用 `superagent_task` 的 `push_issue`（参数 `feature`、`task`，多仓库时加 `repo`）：Host 从该仓库 worktree 的 Git remote 识别 Gitee（优先）/GitHub/GitLab 与 `owner/repo`，覆盖 `git@host:owner/repo.git`、`ssh://git@host[:port]/owner/repo.git`、`https://host[/group/subgroup]/repo.git` 等 SSH/HTTPS 形态。
- 推送按 `platform + owner/repo + number` 幂等：票头已有同仓库 `External` 时更新该 issue（PATCH/PUT 标题与正文），没有才 `POST` 创建；成功后把 `**External:** <platform>:<owner>/<repo>#<number> <url>` 写回票头，不同仓库可保留多条。重复推送不产生重复 issue。外部 issue 只是协作出口，本地票仍是唯一事实源。
- issue 标题取票标题，正文只映射现象、复现步骤、期望与实际、原 Task（`Originating Task`），不读 Workspace 其他文件、Worker Report 或 Context，避免泄漏无关内容；渲染时对当前 token 做一次替换脱敏。
- 凭据先走 DSH `ctx.credentials`（托管文件优先，随后启动环境 / 项目 `.env` / harness-home `.env`），再读进程环境（`GITEE_TOKEN`、`GITEE_ACCESS_TOKEN`、`GITHUB_TOKEN`、`GH_TOKEN`、`GITLAB_TOKEN`、`GLAB_TOKEN` 等），最后回退到本机已登录的 `gitee auth token` / `gh auth token` / `glab auth status --show-token`。token 只放请求头，不写入仓库、票、Report 或日志；401/403/404/422/429 分别说明凭据被拒、缺 issue 写权限、仓库不可见、payload 无效或限流，任何失败都不报成功。
- 推送不关闭、不重开、不添加标签/指派或修改外部 issue 状态，也不调用 Gitee/GitHub/GitLab 工作项 API；只创建或更新已记录的 issue 标题/正文。`done` Task 状态不变，最终由人确认修好并关闭 bug。
- 关闭（外部 issue）：只在 `superagent_review` 收尾后由人显式授权，通过 `close_issues` 执行。收尾整体列出仍未修复的 bug 票（票号 + 标题 + `Regression of` 原 Task，不逐票提醒）与挂在本地已修复（`done`）bug 票上的可关闭 issue；不做 bug 数量统计，不新增阻塞发布标记。`close_issues` 只接受收尾列出的可关闭 selection 或人明确同意的整批 `closeAllCloseable`，未修复 bug 票上的 issue 一律跳过；授权前不发任何外部写请求。Gitee/GitHub 用 `PATCH /issues/<n>` `{ state: "closed" }`，GitLab 用 `PUT /issues/<iid>` `{ state_event: "close" }`；成功后票内 `## Executions` 追加 `external-close:<platform>:<owner/repo>#<n>` 引用，失败写 `external-close-failed:` 与原因。已记录 `external-close:` 的 issue 不再二次请求，重复执行幂等。
- 导入（外部 → 本地）：`superagent_task` 的 `import_issue_preview` 接受 Gitee（优先）/GitHub/GitLab issue URL 或 `<owner>/<repo>#<number>`；短引用用 `repo` 指定仓库 worktree，Host 从该 worktree 的 Git remote 识别平台与 host。解析结果包含 `platform`、`owner/repo`、正数编号，非法 URL、pull/merge request、缺编号、未知 host、缺省 short 引用都在发请求前拒绝并说明原因。
- 读取只走 GET：Gitee/GitHub 为 `/repos/<owner>/<repo>/issues/<n>`，GitLab 为 `/projects/<url-encoded owner/repo>/issues/<iid>`，评论分别为 `/comments`、`/notes`。凭据复用 `push_issue` 的 resolver（DSH 凭据存储/环境层，再回退 `gitee`/`gh`/`glab` CLI），token 只进请求头；默认只取首帖，`includeComments: true` 才追加评论，标题/正文/作者和评论都会对当前 token 脱敏，正文超长会截断。预览返回内容绑定的 `approvalToken`，不写任何文件；已导入的 issue 只报告已有票，不重复拉取。
- 领域主责预判：必须返回 `yes` / `no` / `needs-more-info`、非空 reasoning、至少一个具体代码/文档引用（如 `src/task-tools.ts:517`、`docs/DETAIL.md`）；只复述 issue 标题/正文的 verdict 会被拒绝。Host 不替人判断，verdict 只作为写入内容的一部分。
- 写入闸门：`import_issue_apply` 只有 `confirmed: true` 且带 preview 的 `approvalToken` 才写；写前重新 GET 并校验 token，外部 issue 内容变化即拒绝（要求重新预览）。`yes` 用 `report_bug` 一次写入带 `**Kind:** bug`、`**External:** <platform>:<owner>/<repo>#<number> <url>` 和 `## Import verdict` 的本地票；未知原 Task 时 `Regression of: 无`，发现来源写外部 issue，已知 done Task 时可指定。`no` 写 `.scratch/<feature>/wontfix/<platform>-<owner-repo>-<number>.md`，记录理由、引用、外部 issue 身份与正文，不建票；`needs-more-info` 不写。
- 幂等与只读：workspace 级扫描所有 `.scratch/*/issues` 的 `External` 与 `.scratch/*/wontfix` 记录，同一 `platform + owner/repo + number` 只报告已有票/记录，不重复建票或记录；已有 wontfix 记录时 `yes` 被拒绝并要求人先处理该记录。导入绝不添加标签/评论/指派、不关闭/重开或改状态，也不调用工作项 API。

### 上下文

- `docs/notes/context.md` 使用人类可读、机器可解析的稳定记录格式：稳定 id、日期、来源/作者、来源性质、状态、影响范围、决定/问题、未决问题、取代关系、链接。
- 权威规则：`已确认` 只能来自人确认；agent 推断只能是待确认或已取代；人确认记录不能被 agent 推断记录取代；历史只追加，不删除。
- 串行化 + 原子写入，避免并发丢失更新；旧 Workspace 已有文件时只追加或按取代规则更新，不覆盖无关正文。
- context brief：绑定领域主责在进入/激活 Workspace 时注入一次，≤500 token；含仓库/当前分支、关键文档与完整索引指针、最近最多 5 条上下文记录；不含 PR 状态、聊天流水或 Worker 内容。
- 同一 (Session, Workspace) 只注入一次，Host 重启/恢复后不重复；注入不唤醒会话、不改变工作目录；Worker 永不接收。
- `superagent_context_brief` 可按需读取同一份规则生成的 brief。

### 领域主责绑定（Domain Lead）

- 绑定解析只发生在 Host（`src/workspace-operations.ts` 的 `resolveDomainLead`），面板命令与 `superagent_workspace` 工具触发同一实现，Client 不自行改绑定。`create` / `import`（复用）/ `migrate` 的 `confirmed: true` 落地完成后都会解析该 Workspace 的领域主责；**发起这些动作的会话永不被写入 `planningSessionId`，cwd 也不变**（总控因此不会被绑成领域主责）。
- 没有领域主责（`planningSessionId` 为空，或它指向的会话已不存在、`ctx.agents.get` 取不到）→ 新建一个领域主责会话（`ctx.sessionController.create({ workspaceId })`）、写入绑定、`notifyBound`，并给该会话排队一条接手提示：新建 / 复用 / 迁移来源、仓库表与契约 tag 现状；`initEligible` 的 Workspace 还提示在该会话里用 `superagent_init` 的 `prepare` 选初始化范围（初始化范围的选择不移到发起者会话）。
- 已有存活领域主责 → 动作返回「复用 / 新立」选择点（`binding.status = "choice-required"`、`planningSessionId` 为现有会话、`choices = ["reuse", "new"]`），此时不改绑定；调用方把用户选择作为 `binding: "reuse"` 或 `binding: "new"` 再调一次。`reuse` 沿用（`status = "reused"`）；`new` 新建并绑定一个会话（`status = "rebound"`、带 `previousPlanningSessionId`），旧会话从记录解绑、降为普通会话，**历史保留可读**，Workspace 数据不删除。
- `planningSessionId` 指向的会话已不存在时按「没有领域主责」处理：新建会话并覆盖旧值，不把失效 id 当成可复用对象。
- `create` / `import` / `migrate` 的可选参数 `binding`（`reuse` / `new`）只用于回答上述选择点；`migrate` 只有落地形态解析绑定（预览形态不解析）。`enter` / 面板 Take over 仍是显式绑定动作（调用者把自己绑上）；解绑只改 Workspace 记录的 `planningSessionId`，旧会话保留历史并降为普通会话。
- 1:1 不变量（一个领域主责会话只绑一个 Workspace）：`enter` / 面板 Take over 在绑定前检查该会话是否已是另一个 Workspace 的 `planningSessionId`；已绑则整次动作被拒（`user-action-required`，列出已绑 Workspace 并提示先 `release`），不静默换绑、不改 cwd、不建立第二个绑定。换绑路径只有先 `release` 旧 Workspace 再 `enter` 新 Workspace（或 `create` / `import` / `migrate` 的 `new` 选择新建会话并解绑旧的）；任何写路径都不会让一个会话成为两个 Workspace 的 `planningSessionId`（`resolveDomainLead` 写绑定前也会清除同一会话的其它绑定）。
- 解绑 / 换绑后旧会话降为普通会话，面板角色回落到其它角色（无其它角色即 `other`），不再出现在该 Workspace 的领域主责读取里；历史会话与 Workspace 数据（记录、文档、仓库）不受影响。
- 读取侧（`workspace-read-route.ts` / `portfolio-controller.ts` / `panel-session-role.ts`）共用 `src/domain-lead-binding.ts` 的 `uniqueBoundWorkspace` 按唯一绑定解析，不再用 `find(...)` 取第一个匹配；若历史数据仍把同一会话绑到多个 Workspace，这些读取按「没有唯一绑定」处理（不给 `domain-lead` 角色、不猜 Workspace），而不是显示第一个。

### Task 与 Worker

- Task 复用 `.scratch/<feature>/issues` 的票；triage `Status` 永不改动，插件只追加 `Execution` / `Worker` / `Reports`、`## Executions` 区，以及人显式推送或导入时写入的 `External`。
- 执行状态：`draft / pending / running / review / done / blocked / needs-decision / failed`；`review` 与 `done` 明确区分，`Worker` 字段在运行时指向活动 Worker、空闲时为 `none`。
- 新建的票（缺 `**Execution:**` 字段）按 `draft` 处理：`draft` 是初始执行态，不是 `pending`。`draft` 不就绪（`TaskView.ready=false`、`eligibility=not-pending`），也不产生 `need_you`；`portfolio-auto-schedule` 复用 `TaskOperations.readiness().ready` 判定可调度前沿，所以不会为 `draft` 票（或只含 `draft` 票的 feature）开 run。领域主责自建的票不会自动定稿：先问用户，用户明确说「可以跑 / 定稿」之后才用 `superagent_task` 的 `set_execution` 把 `draft -> pending`，票才进入就绪前沿；用户没说之前保持 `draft`，不许自行定稿。`set_execution` 从 `draft` 只允许到 `pending`（`draft -> running` 等仍被拒）；其它执行状态之间既有的合法转换不变（`pending` 仍然只能到 `running`，不能退回 `draft`）。同一语义也适用于整体评审闸门：`draft` 不属于当前 Task 集，不阻塞 `superagent_review` 记录 `pass`；closeout 必须显式列出被排除的 draft 票（票号 + 一句「未参与本次评审」），`superagent_review status` 用 `unfinishedTaskIds`（已定稿但未完成/未集成）与 `unfinalisedTaskIds`（未定稿的 draft）区分两类门禁；若全部票都是 draft，评审拒绝并给出可读原因「没有已定稿的票」，而不是把它说成「有未完成的 Task」。`draft -> pending` 后这张票立刻重新进入就绪前沿与评审闸门（旧的 `pass` 随即变 stale），语义可逆、不丢状态。`superagent_run status` 的 `unfinished` 同样只数已定稿票，draft 单独以 `draft (unfinalised)` 计数。
- 旧票缺少执行字段时按 `draft` 处理（`src/task-tickets.ts` 的 `DEFAULT_EXECUTION_STATE` 是唯一默认值；读取不写回票面，后续写入时才补上 `**Execution:**`）；`Blocked by` 支持票号、feature 限定 id 或唯一标题，未解析/歧义的阻塞项使任务不适格并报告。
- Task worktree：`<workspace>/.scratch/<feature>/worktrees/<NN>-<slug>/<repo>`，每仓库一棵，分支 `task/<feature>/<NN>-<slug>`，从创建时需求 HEAD 建立；已分配分支可 fetch / push、可创建 PR，但不 rebase 到需求分支（集成仍是非快进 merge；见 [仓库与主干](repos.md)）。
- 创建前检查需求 Worktree 干净（含未跟踪，忽略规则除外）；不干净就拒绝，不 stash/提交/reset。拒绝的错误文本列出 `git status --porcelain` 的具体路径（每仓库至多前 5 个，其余给数量），区分未提交修改（uncommitted modifications）与未跟踪文件（untracked files），并提示常见原因是领域主责直接改了仓库文件；同一文本进入 run 的 `stopMessage` 与派生的 need_you 行。
- `superagent_task` 的 `set_execution` 成功把票转为 `done` 后，自动对该票尝试一次与 `cleanup_worktree` 相同的 cleanup；`integrate` 成功后既有的自动 cleanup 行为不变（已清过的再尝试是 no-op）。守卫不变：只有 `execution=done` 才清，任务分支有未合并提交不删，任务 worktree 脏（含未跟踪文件）时保留现场，外来路径/分支拒绝清理。清理成功会移除干净的任务 worktree 与任务分支；清理失败不回滚成功的 `done`，现场保留，结果里以 `cleanup.error` 和 `message` 给出可读原因。
- Task Packet 五块校验：任务契约、逐 repo 资源、仅人确认的事实、权限与工具、交付契约；不建持久化文件，Worker Session log 是实际输入记录。
- Worker 通过官方 subagent `spawn` 非继承启动，cwd 为任务根目录（只读 Task 为 Workspace 根）；初始输入只含 Task Packet。Worker 的 cwd 不变：任务根目录位于 feature 目录之下，DSH 的 AGENTS.md 链（项目根到 cwd 之间）也会带上 `.scratch/<feature>/AGENTS.md`；编排者自己的 cwd 是 `.scratch/<feature>/`（见 runs 域文档）。
- Worker 的 `startActivation` label 是 `Worker · <taskId>`，spawn `name` 是 `worker-<taskId 的 slug>-<workerId 前 8 位>`；与编排者的 `编排者 · <feature>` / `Orchestrator · <feature>` label 和 `orchestrator-` name 一起，让 DSH 自带「子智能体」分栏可区分角色、`path` 与悬停「来自：…」显示层级（DSH 的分栏本身不改）。
- Worker 工具/skill 由 Task Packet 决定，经官方 `tools.restrict`/`guard` 限制；插件任务/上下文/初始化/编排工具对 Worker 禁用，`structured_output` 保留；Worker 不能写票或 Context。
- Report：`done` 必须有非空验证证据；非 `done` 必须说明原因与已完成部分；写 Task 的 `done` Report 还必须在 `commits` 中列出至少一个 commit SHA，供集成校验；无效或缺失 Report 记为 failed，不伪造成功。
- Worker 指引写在每个 Task Packet 的 Delivery contract 规则（全局生效）：Worker 只跑与本次改动相关的测试加 build/typecheck，不再要求全量；Report 的 `verification` 必须写实际执行的命令与结果。Host 不解析、也不重跑 Worker 的命令。票面 acceptance、委派 plan 或仓库 `testEnvironment` 仍写 `pnpm check` 之类全量命令的旧模板措辞不改变这一点：Delivery contract 明确那属于集成后 Host 验证闸门的要求、不是 Worker 要跑的命令；`testEnvironment` 只描述相关测试的环境或命令。
- Worker `done` → 票进入 `review`，其余状态映射为对应执行状态；Report 追加在 `## Executions`，不覆盖票上其他内容。
- Report 可选的结构化 `needs`（`answer` / `review` / `blocked`）写在对应 `### Execution N` 的 `- **Needs:**` 行（缺省不写）；Host 校验 `needs` 与 `reportStatus` 的映射（`done` → `review`、`needs-decision` → `answer`、`blocked`/`failed` → `blocked`）以及当前执行状态（只能处于 `running` 或映射后的状态；`done` 票不重开），冲突时拒绝写入并说明原因。老票没有 `needs` 时按执行状态推导，不回填。
- `needs-decision` 有一个显式人工出口：`superagent_task` 的 `answer` action 要求非空 `answer`（可选 `reference`），把答案作为新的 `### Execution N` 追加进 `## Executions`（`Status: answered`、`Worker: none`、`Summary` 为答案，可选 `Reference`），再把票头改回 `Execution: pending` / `Worker: none`，不删除任何历史；票随即重新进入就绪前沿，控制面可再次调度。`set_execution` 仍禁止 `needs-decision -> pending` 并提示改用 `answer`；`done` 票永不重开，其他执行状态也不接受 `answer`，因此重开不可能跳过已记录的人工回答。
- `blocked` 也有一个显式人工出口：`superagent_task` 的 `resolve` action 要求 `disposition`（`done` / `needs-decision`）、非空 `resolution`（处置说明）与非空 `evidence`（merge commit、验证输出等）。它把处置追加为新的 `### Execution N`（`Status` 为目标状态、`Worker: none`、`Summary` 为处置说明、`Verification` 为证据），再把票头直接写到目标状态，不经过虚假的 `running` 中间态；`done` 记录的 `Reference` 为 `integration:<task>`，集成完整性门禁（`isIntegrated`）由此识别这张人工集成票。`set_execution` 仍禁止 `blocked -> done`（也禁止 `blocked -> needs-decision`）并提示改用 `resolve`；`done` 票永不重开，其他执行状态不接受 `resolve`；bug 票仍必须先有带回归证据的 done Worker Report。历史只追加，绝不记录从未存在的 Worker。
- merge 冲突类 `blocked` 与验证失败类 `blocked` 可区分：集成因 merge 冲突中止时，这条 `blocked` 执行记录的 `Reference` 写 `integration-conflict:<task>`（验证失败写 `verification:<task>`；其他集成失败仍写 `integration:<task>`）。`TaskView.blockedCause` 暴露为 `integration-conflict` / `verification-failed`，`need_you` 行与只读的 `readiness` / `need_you` 文案据此显示「需要先解冲突」。冲突类 blocked **不是** run 入口：`featureNeedsRun` 不会因 `blockedCause=integration-conflict` 返回 true，否则每次 run 都会再撞同一个冲突。
- merge 冲突解完后有一个显式「重新集成」出口：`superagent_task` 的 `requeue_integration` action 要求非空 `resolution`（领域主责怎么解的冲突）与非空 `evidence`（新的 task 分支 HEAD、解冲突后的 merge commit、验证输出等）。它先追加一条新的 `### Execution N`（`Status: requeued`、`Worker: none`、`Summary` 为处置说明、`Reference` 为 `integration-requeue:<task>`、`Verification` 为证据），再把票头写回 `Execution: review` / `Worker: none`（待集成），不写 `running`、不伪造 Worker。它只接受 `blockedCause=integration-conflict` 的 blocked 票：验证失败类会被拒并提示走既有验证重跑（`integrate` 只重跑验证、不重派 Worker），其他 blocked 票提示改用 `resolve`；票一旦离开 blocked，重复调用被拒且不追加重复记录。`set_execution` 仍禁止 `blocked -> review`（也禁止 `blocked -> done` / `blocked -> needs-decision`），拒绝文案指向 `requeue_integration` / `resolve`。声明后票回到 `review`（Host 自动集成的等待态），下一次 run 才因 `awaiting-integration` 重新集成。解冲突时须让 done Report 里的 commit SHAs 仍在 `baseline..taskBranch` 内（例如在 task 分支上提交解冲突、不重写 Worker 已报的 commit），否则会按既有的 commit 证据门禁拒绝。
- `need-you` 没有第二份存储：`src/task-stage.ts` 的纯函数从执行状态、最新 Worker Report 状态、`needs` 与结构化的 `waitingOn` 按固定顺序（`done` → ended；`draft` / `running` 先行排除；**已知可自愈条件 → `waiting`（先于 person）**；没有等待证据的 `pending` → idle；再 `answer` → `blocked`）推导 `person / working / waiting / idle / ended`。`waitingOn` 是 `{ kind: 'ticket' | 'feature' | 'slot', ref }`：等本 feature 的某张票、等某个 feature 收尾，或已经有活但没有空闲 Worker slot（`ref` 为空串）；`waiting` 一律不进人的待办，`need_you` 只收 `person`，`person` 只留真正要人的冲突 / 验证失败 / 待回答。`draft` 的 Task 视图不采用历史 Worker Report 的 `needs`，因此 `draft` 永不产生 `need_you` 行。`review`（Worker done 后待 Host 自动集成的中间态）不是 `person`，派生为 `working`：`done` Report 状态或 `needs: review` 都不再产生「等人验收」的 person 行；`need_you` 只列 `blocked` / `failed` / `needs-decision`、编排者失败与 `contract-tag-missing:<feature>`（run start 因契约 tag 缺失被拒时落下的行，见 [仓库与主干](repos.md)）。run 因其他原因停下时，finalize 把仍处 `review` 的票转 `blocked`（`Execution` 改写，Report 与现场保留），这些票随后进入 `need_you`。`superagent_task` 的 `need_you` action 只读遍历当前 Workspace 所有 feature，返回 `stage === 'person'` 的票（`id`、`title`、`feature`、`waitsFor`、`execution`，以及可选的 `blockedCause`：`integration-conflict` / `verification-failed`）且不改变任何状态。同一个查询也经只读 HTTP route 的 `need-you` action 和 `superagent-workspace` 会话命令的 `need-you` action 暴露给工作台页签，结果同为 `{ workspace, tasks }`；这些读取入口没有写路径。
- `need_you` 每行还带 Host 权威的可选字段 `rowKind`（`derived` / `ticket`）与 `hint`（一句话「为什么等人 + 怎么处理」，中英跟随 Host 语言）。票行的 `rowKind` 恒为 `ticket`；`run-dispatch-failed:` / `run-needs-decision:` / `orchestrator-failure:` / `orchestrator-report-missing:` / `contract-tag-missing:` 等合成行恒为 `derived`。`hint` 由 `src/task-stage.ts` 的 `needYouRowHint` / `needYouTicketKind` 按 `needs-decision` / `blocked` / `conflict`（merge 冲突类 blocked，文案要求先解冲突再 `requeue_integration`）、`failed` / `review` / 派生行生成，行类型是 `src/task-operations.ts` 的 `NeedYouTaskRow`。面板 `need-you` 读（HTTP route 与会话命令回退）、`superagent_task` 的 `need_you` 与总控 `controller.needYou` 跨 ws 聚合三条来源都带这两个字段（总控的 major 修复请求行带 `rowKind: 'derived'` 与审批指引）；读取语义不变，仍不产生写入、不创建领域主责、不写 `command` 行。旧 Host 缺字段时 Client 按 id 前缀与本地 zh/en 文案兜底，行为与 25 一致。

### Feature 状态投影（`feature-state`）

- `src/feature-state.ts` 是 feature 状态的唯一投影：纯派生、每次调用现算、不落盘、不缓存跨调用（显式归档的 `.archive.json` marker 是 feature 目录里唯一新增的文件，不属于投影缓存或持久字段）；`src/index.ts` 只再导出该模块。输入全部复用既有读取器——`TaskOperations.list` / `listForProjection` 的票视图、`WorkspaceRunStore.read()` 的 run 记录、`FinalReviewStore.read()` 的当前整体 review、`RepairRequestStore.read()` 的修复请求、`ctx.agents.get()` 的会话状态，以及 `.scratch/<feature>/spec.md` 是否存在；不新增持久字段或状态文件。
- 每个 feature 的投影是 `{ feature, hasSpec, stage, flags, counts, tasks?, specBudget? }`（`tasks` 是本 feature 每张票的 `{ id, number, title, execution, stage, waitingOn? }`，与 `TaskOperations.list` 的同一份视图，供面板「票进度」分栏直接分组，Client 不重算 stage），`counts = { total, done, blocked, ready }`。`done` 只数 `Execution: done`，`blocked` 只数 `Execution: blocked`，`ready` 只数 `Execution: pending` 且 `TaskView.ready` 的票（与 `TaskOperations.readiness().ready` 同一谓词，`counts.ready` 即其条数，不等于 `stage === 'ready'`）；`draft` 不计入 `ready`。`specBudget?` 是该 feature `spec.md` 的行数、UTF-8 字节数与预算判定（见下面的体积预算决策记录），只是卫生标记：`stage`、`flags` 与 `schedulability` 的判定都不读它，没有 `spec.md` 时该字段缺省。
- 8 个 stage 固定按下面的顺序判定，第一个命中即返回：`empty` → `done` → `unreviewed` → `running` → `waiting` → `ready` → `stalled` → `stopped`。

| 顺序 | stage | 判据 |
| --- | --- | --- |
| 1 | `empty` | 没有 `.scratch/<feature>/spec.md`，或有 spec 但没有任何票 |
| 2 | `done` | 已定稿的票全部 `Execution: done`（`draft` 不计入当前 Task 集），且有覆盖当前已定稿票 id 集合的 `pass` 整体 review |
| 3 | `unreviewed` | 已定稿的票全部 `Execution: done`，但没有覆盖当前已定稿票 id 集合的 `pass` 整体 review（含 run 停在 `waiting-review`） |
| 4 | `running` | run 记录状态为 `running` |
| 5 | `waiting` | run 记录状态为 `waiting-integration`，或没有 ready 票且仍有 `TaskView.stage === 'waiting'` 的票（等票 / 等 feature / 等 slot） |
| 6 | `ready` | 存在 `execution=pending` 且 `Blocked by` 全部 done 的票（`TaskView.ready`）；`draft` 不是 `pending`，不命中 |
| 7 | `stalled` | 没有可推进的票、没有 run 在跑、也没有等待中的票，且 run 不是以 `stopped` / `failed` 结束（典型：票全部 blocked） |
| 8 | `stopped` | run 以 `stopped` / `failed` 结束，且之后没有新的 ready 票（顺序 6 会先命中） |

- 只有 `draft` 票（没有 `pending` 就绪票）、也没有 run 在跑的 feature 落到 `stalled`，不是 `ready`；这类 feature 的整体评审也会被拒（没有已定稿的票）。
- 4 个 flag 独立判定、可与任意 stage 并存，固定按 `blocked` → `awaiting-human` → `repair-request` → `archived` 输出：`blocked`（有 `execution=blocked` 的票）、`awaiting-human`（有 `TaskView.stage === 'person'` 的票）、`repair-request`（该 feature 有 `status=open` 的修复请求）、`archived`（`.scratch/<feature>/.archive.json` 显式归档标记存在）。`archived` 不改变 stage；归档资格就是 `stage === 'done'`。
- 与既有判据的关系：`stage === 'ready'` ⇒ `TaskOperations.readiness().ready` 非空（同一 `TaskView.ready`，测试钉住）；反之 `TaskOperations.readiness().ready` 非空 ⇒ `stage === 'ready'` 只在没有 run 在飞时成立——有 run 在飞（`running` / `waiting-integration`）时按上面的判定顺序先命中 `running` / `waiting`，而 `readiness().ready` 仍非空。`awaiting-human` 与 `needYou()` 的 `stage === 'person'` 是同一判据的两种表达，`stage === 'waiting'` 的票则只出现在 `tasks` 与面板的等待分栏里、永远不进 `need_you`；`done` 与 run 完成门禁共用「当前 review」——`reviewedTaskIds` 等于当前已定稿票 id 集合（`draft` 不在集合内，定稿后才会加入并使旧 pass 变 stale）且 verdict 为 `pass`。`readiness` / `need_you` / 自动调度暂不改，仍各自计算。
- Workspace 级聚合入口 `createFeatureStateOperations(ctx, { tasks, ...stores })` 的 `workspace()` 返回按 feature 名排序的未归档投影 `features` 与只读归档段 `archived: FeatureState[]`（每项 stage 仍 `done`、flags 含 `archived`；这是面板「已归档 (N)」列表的数据源），以及 Workspace 级（不按 feature 重复）的 `sessions` 段（已归档 feature 不贡献 orchestrators / workers）：`controller`（总控，id 来自 `portfolio-controller.json`）、`planning`（领域主责，id 来自 Workspace 记录的 `planningSessionId`）、`orchestrators`（run record 的 `owner`，旧记录缺 `owner` 时退回 `planningSessionId`）、`workers`（`execution=running` 票上非 `none` 的 Worker）。状态由 `ctx.agents.get(sessionId)` 现查：live 且 `status === 'idle'` 为 `idle`，live 且非 idle 为 `busy`，id 已记录但查不到为 `cold`，id 未记录为 `unrecorded`。feature 按 `.scratch/` 下非隐藏目录枚举（有 spec 但没有 `issues/` 目录也是 `empty`）。单测在 `test/feature-state.test.ts`。

- 投影有两个只读暴露入口，共用同一份实现：模型工具 `superagent_status` 在 `src/feature-state-tools.ts` 注册（`src/index.ts` 的 `apply()` 在四个域注册完成后调用 `registerFeatureStateTools`），面板只读 HTTP route 的 `action=state` 在 `src/workspace-read-route.ts`。工具入参 `{ workspace?, feature? }`：省略 `workspace` 时用当前绑定 Workspace（admission 走 `WorkspaceOperations.requireBoundMain`），省略 `feature` 返回 Workspace 聚合 `{ workspace, features, archived, sessions }`（`features` 与 `sessions` 跳过已归档 feature，`archived` 是只读归档列表），给出 `feature` 返回单个 `{ feature, hasSpec, stage, flags, counts, tasks?, specBudget? }`（`tasks` 是同样的票行，旧消费方可忽略；`specBudget` 是同一份读取顺带量出的体积预算，旧消费方可忽略），即使该 feature 已归档也照样返回（带 `archived` flag）。route 的 `state` action 与 `overview` / `need-you` 共用同一套 query 校验（不接受 `path`、未知字段拒绝）、live `sessionId` admission 和 `requireBoundMain`，返回与工具相同的 Workspace 聚合；对同一 Workspace，两者形状和取值一致。`WORKSPACE_PANEL_READ_ACTIONS` 因此也列出 `state`，面板可用 `readWorkspacePanel` 直接读同一只读投影。
- 跨 Workspace 只读投影：`FeatureStateQuery` / `WorkspaceFeatureStateQuery` 的 `crossWorkspace: true` 让 `feature-state.ts` 通过 `TaskOperations.listForProjection({ workspace, feature })` 直接读显式 Workspace root 的票（与 `list` 同一份 `loadTickets` / `viewsFor` 票视图派生），不要求调用 Session 绑定该 Workspace；省略或为 false 时仍走原来的 `TaskOperations.list` → `requireBoundMain`，绑定 Workspace 的取值不变。只有 `/superagent-authority options` 使用它，所以该列表里非本 Session 绑定的 Workspace 也给出真实投影，而不是因绑定拒绝被 catch 成误导性的 `empty`。`listForProjection` 是 `src/task-operations.ts` 的只读、显式根入口，不参与写路径，也不改变任何授权 / admission：`superagent_status` 与 read route 仍在进入投影前走 `requireBoundMain`。单测在 `test/portfolio-run-authority-operations.test.ts`，真实 Host 契约测试在 `test/host/authority-options-state.test.mjs`（多 Workspace：非绑定 Workspace 的 `featureStates` 与绑定到它的主 Session 的 `superagent_status` 投影一致）。
- 两个入口都只经 `createFeatureStateReader` 调 `feature-state.ts` 的 `createFeatureStateOperations`，不各写一套派生，也不各自重塑输出（工具与 route 的形状不得分叉）。两者都只读：不写票、run、grant、修复请求或会话状态，连续调用重读现有记录且结果稳定。输出 schema 中 `stage` / `flags` 是开放字符串（不用 enum），对象也开放（`additionalProperties: true`）：字段只增不改，未知 stage / flag 值由消费方按未知降级显示而不是崩。Worker/subagent 永远不可见也不可调用（`guardToolFromWorkers`）。单测在 `test/feature-state-tools.test.ts`，真实 Host 契约测试在 `test/host/feature-state-route.test.mjs`。

- 显式归档状态（feature-archive）：`src/feature-archive.ts` 读写唯一归档 marker `.scratch/<feature>/.archive.json`，内容 `{ archivedAt, archivedBy, feature, workspace }`（`archivedAt` 为 ISO 时间；`archivedBy` 是执行归档的绑定领域主责 Session id）；marker 存在即 `archived`，坏 JSON 仍视为已归档。`superagent_workspace` 新增 `archive-feature` / `unarchive-feature` action（`superagent-workspace` 命令接受同名 JSON action，带 `feature`；可选 `path` 必须等于绑定根），都走 `WorkspaceOperations.archiveFeature` / `unarchiveFeature` → `requireBoundMain`：非绑定领域主责与 Worker 被拒（`not-main-session` / `worker-not-eligible`）。`archive-feature` 只在共享投影 `stage === 'done'` 时成功，其它 stage 抛可读的 `invalid-request` 且不写 marker；已经归档时再次归档是幂等成功并保留原 marker。`unarchive-feature` 只删 marker（本就没有时为幂等 no-op）。归档 / 恢复只增删 marker：feature 目录、spec、issues、worktree 都不动。投影始终读 marker，因此显式单个 feature 读仍返回该 feature 并带 `archived` flag，`stage` 仍 `done`。
- 全量读取跳过已归档 feature：`createFeatureStateOperations().workspace()` 的 `features`（和 `sessions`）；`superagent_portfolio dispatch_options` 的 `options`（`shortIds` 也不再解析到它，落到 `unresolved`）；`/superagent-authority options` 的 `features` / `featureStates`（同名 Workspace option 上的 `archived: FeatureState[]` 只读段是面板数据源；无调用 Agent 时归档段仍按 marker 给出并带 `archived` flag；Domain Lead summary 的 selected scope 也按 `workspace.features` 过滤）；`scanPortfolioAutoSchedule` / 调度 tick（`all` 与 `selected` scope 都跳过，`skipped` 记 `reason: 'archived'`；依赖可注入 `isArchived`）。`src/feature-archive.ts` 不新增插件数据文件、不参与授权判定；archive 写路径只写 marker。相关单测：`test/feature-state.test.ts`、`test/feature-state-tools.test.ts`、`test/portfolio-controller.test.ts`、`test/portfolio-auto-schedule.test.ts`、`test/portfolio-run-authority-operations.test.ts`；真实 Host 的 archive / unarchive / 投影流程在 `test/host/feature-state-route.test.mjs`。

### 按域注册（`src/register/`）

- **入口**：`src/index.ts` 的 `apply()` 只保留组合：校验 `Config` → `createRegisterShared` 构造 `shared` → 依次调用 `registerWorkspace` / `registerTasks` / `registerRuns` / `registerPortfolio` → 完成需要后置域 operations 的延迟注册 → 集中安装角色策略（orchestrator / 总控身份恢复监听）与 `portfolioAutoScheduler`。角色策略的 `agent/created` 监听必须先于各域的 Worker 可见性监听注册（`agent/created` 串行派发，冷恢复的编排者要先回到角色），所以它排在四个 register 之前。
- **`shared`**：`src/register/shared.ts` 的 `RegisterShared` 只含跨域共享依赖：有效 `Config`、`git` runner、Workspace / repair-request / run / run-grant / batch / final-review / run-authority / Portfolio Controller store，以及 `runActivity` 租约句柄；每个域自己创建 operations，并把后续域要用的句柄发布到 `shared.workspace` / `shared.tasks` / `shared.runs` / `shared.portfolio`。`afterDomains` 队列承载要等所有域都就绪的注册（workspace 的只读 route 与 `superagent-workspace` 命令）。
- **`src/register/tasks.ts`**：`registerTasks(ctx, shared)` 负责 Task 域的注册：`createTaskOperations` 与 planning wakeup、`superagent_task`、`superagent_task_packet`、`superagent_worker` 与 `GlobalWorkerCapacityLimiter`（`createWorkerPolicyRegistry` 也在这一域内、按原顺序在 task tools 之后创建）、worktree / 集成（verify）/ 外部 issue、`superagent_repair` 与修复请求、`workspace-repair` skill。
- **其余三个域**：`src/register/workspace.ts` 负责 Workspace / context / init / context brief operations、对应工具、面板只读 route（client 的 read route 归 workspace，不单独建模块）、`superagent-workspace` 命令与 workspace-init / grill / to-spec / to-tickets / report-bug skill；`src/register/runs.ts` 负责 run operations 与 `superagent_run`、恢复与整体 review；`src/register/portfolio.ts` 负责 Portfolio Controller、run authority、`superagent_portfolio` / `/superagent-authority`、批次与 workspace-dispatch skill。
- **对外 API 与扩展点**：原 `index.ts` 的 `export` 汇总按域搬到四个模块，`index.ts` 用 `export * from './register/<domain>.js'` 逐域再导出，调用方 import 路径与既有导出名不变。新增一个工具只改它所在域的 `src/register/<domain>.ts` 和工具文件，`index.ts` 不用动。

### Host 描述的 zh/en 文案

- 工具与 skill 的英文描述和它的中文文案写在同一个定义文件里：每个工具文件（如 `src/task-tools.ts`）导出自己的 `*_DESCRIPTION_ZH`，参数的中文文案通过 `localizeHostText(ctx, english, chinese)` 就近写在参数 schema 旁；skill 文案同样在 `src/skills.ts` / `src/repair-command.ts` 的 skill 定义处成对出现。仓库不再有集中的英文→中文映射表。
- `localizeHostText` 只在 Host 激活语言为 `zh` 且传入了中文文案时返回中文；英文环境或缺少中文文案时一律回退英文原文。工具名、参数名、枚举值与执行逻辑不随语言改变。
- 新增一个工具（或给新工具加中文文案）只改该工具自己的定义文件；新增中文文案不需要、也不应该改其它文件。

#### 决策记录：解析票的 `**Docs domain:**`，但不用它改准入（workspace-lifecycle/08）

1. **解析。** `src/task-tickets.ts` 新增 `TICKET_DOCS_DOMAINS`（`runs` / `tasks` / `portfolio` / `verify` / `repos` / `client`）与 `parseDocsDomains`：按逗号（含全角）、分号、顿号、斜杠与空白切分，小写归一、去重、只保留六个合法域；`parseTicketContent` 把 `**Docs domain:**` 解析为 `ParsedTicket.docsDomain`（一个合法域都没有时为空数组，不猜）。`TaskView.docsDomain` 原样带出（仅当至少一个合法域时出现），`superagent_task` 的输出 schema 声明该可选字段。
2. **只读诊断，不改准入。** `docsDomain` 只被可调度性判定读取：缺该行（或没有合法域）是一张票的 `missing-docs-domain` 缺陷，和 `invalid-execution` 一样会被点名。就绪判定、`featureNeedsRun`、`delegate` / `start` 的准入（spec + 可开工票）一律不变——一张已经 ready 的票不会因为缺 `Docs domain` 变得不可调度；只有在该 feature 本来就不可调度时，这个缺陷才会成为被点名的那条原因。
3. **缺陷去重。** `feature-schedulability-read.ts` 的 `ticketDefects`：`Execution` 非法只报 `invalid-execution`（不再叠加一个同因的 `ineligible`），`Execution` 合法但 `eligibility === 'ineligible'` 才报 `ineligible`；`done` 票不报任何合规缺陷（它本来就不在就绪前沿）。
4. **测试。** `test/task-tickets.test.ts` 覆盖合法多域、大小写 / 全角分隔、去重、未知值不猜、缺行；`test/feature-schedulability.test.ts` 与 `test/portfolio-auto-schedule.test.ts` 覆盖缺 `Docs domain` / 非法 `Execution` 被逐字段点名，以及合规票照常调度。

#### 决策记录：票依赖图在每次可调度性判定时现算（agent-robustness/31）

1. **图是派生量。** `src/feature-schedulability.ts` 的 `featureDependencyGraph` 从 `FeatureSchedulabilityTicket.blockedBy`（`schedulabilityTickets` 由 `TaskView.blockers` 投影）现算邻接表；不缓存、不落盘、无后台扫描。`blockedBy` 保留声明边（含指向 `done` 的边）以便识别陈旧环，活跃边则同时剪掉 `done` 源与 `done` 目标。
2. **两类原因与完整路径。** 未完成票构成的活跃环判 `dependency-cycle`，`problems[].detail` 是完整闭环路径（`01 → 02 → 03 → 01`，自引用为 `01 → 01`）；未完成票上的未解析 / 歧义引用判 `dependency-unresolved`，detail 保留 `unresolved blocker "<raw>": <reason>`。两者 `nextStep` 都是 `fix-dependencies`，且在 `runnable` 之前判定：有环或悬空引用的 feature 即使还有一张 ready 票也拒绝起 run。
3. **`done` 立即出图。** `done` 票不作为活跃节点、不贡献活跃边，它自己的 `Blocked by` 失效，依赖它的票也不再等待；环上全部成员都 `done` 时只输出 `stale-dependency-cycle` 提示，`schedulable` 保持原判（有可开工票时仍是 `runnable`），不会被陈旧声明永久误判成死锁。
4. **共享判定与拒绝。** 面板（`feature-state` 投影 / `superagent_status` / read route）、总控 `delegate`、自动调度 tick 都调用同一 `classifyFeatureSchedulability`；自动调度在把 pair 当候选之前先取这份判定，不可调度就进 `unschedulable` 并带按 `skipReasonForSchedulability` 映射的 `dependency-cycle` / `dependency-unresolved` skip reason，原因文本与面板逐字一致，不是警告、也不是静默跳过。
5. **反馈闭环。** `recordDependencyGraphRepairs`（`src/portfolio-auto-schedule.ts`，由调度 tick 调用）为每个图缺陷 feature 写一条 `repair-requests`：`kind: ticket`、`risk: routine`，`phenomenon` 含原因、完整路径和全部涉及票号，`suggestion` 指向要检查 / 去掉的冗余 `Blocked by` 边；键是 `(workspace, feature, task, kind)`，未变化的 open 记录不重写。领域主责改票后下一次判定自动恢复，无需清状态、重启或重排 DAG。
6. **测试。** `test/feature-schedulability.test.ts` 覆盖三票环、自引用、悬空、`done` 剪枝、陈旧环、无环回归与无缓存恢复；`test/task-operations.test.ts` 覆盖真实票面到图投影；`test/portfolio-auto-schedule.test.ts` 覆盖共享 skip reason、断环恢复、`done` 后依赖票可调度与修复请求；真实 Host 契约测试在 `test/host/feature-state-route.test.mjs` 与 `test/host/portfolio-controller.test.mjs`。

#### 决策记录：spec / 票的体积预算只在读取时量，且不参与调度（process-hygiene/04）

1. **预算与度量。** `src/feature-schedulability-read.ts` 新增 `SPEC_LINE_BUDGET = 200`、`SPEC_BYTE_BUDGET = 8 * 1024`、`SpecBudget`、`measureSpecBudget` 与 `readFeatureSpecBudget`：读 `spec.md` 时顺带算出行数与 UTF-8 字节数，两个维度分别给 `lineExcess` / `byteExcess`。判定用严格大于（`>` 而不是 `>=`）：恰好 200 行、恰好 8192 字节都不算超。中文 / emoji 按字节（`Buffer.byteLength(..., 'utf8')`）而不是字符数计算。
2. **便宜且不落缓存。** 度量只处理刚读到的内容（一次按行切分 + 一次字节计数），除这两个计数外不做任何内容分析，不新增定时任务、不写缓存文件；`feature-state.ts` 的投影每次调用都重读 `spec.md`，所以 spec 改小后下一次投影立即恢复「未超预算」。
3. **票同理。** `src/task-tickets.ts` 新增 `TICKET_LINE_BUDGET = 60`、`ticketBudgetOverrun(number, content)`（返回 `{ number, lines, budgetLines, excessLines }`，不超过 60 行返回 `undefined`）与 `measureTextSize`；`parseTicketContent` 顺带返回 `size: { lines, bytes }`，因此票的读取路径不需要再读一次文件。票超预算同样点名到票号与行数，并给出超出量。
4. **不影响调度。** `FeatureState.specBudget` 只是投影里的卫生标记：`stage`、`flags`、`schedulability` 的判定完全不读它，`classifyFeatureSchedulability` 的准入规则也不变。测试钉住「同一个 feature 用 220 行 spec 与 150 行 spec 得到逐字段相同的 `schedulability`」，以及 Host 只读 route 上超预算的 feature 仍然 `stage=ready`、`reason=runnable`。
5. **测试。** `test/task-tickets.test.ts` 覆盖票的 60 行边界、超出量与多字节字节计数；`test/feature-state.test.ts` 覆盖 spec 的 200 行 / 8KB 两维边界、严格 `>`、中文按字节、读取不写任何文件（含 DSH_HOME 与 Workspace 快照）以及调度结果不变；`test/host/feature-state-route.test.mjs` 覆盖 `specBudget` 同时出现在 `superagent_status` 与只读 route 的同一份投影上。

#### 决策记录：卫生巡检只算计数、明细按需（process-hygiene/06）

1. **一份推导，两个入口。** `src/hygiene-sweep.ts` 的纯函数 `computeHygieneSweep(facts)` 从已读事实算出六组与 `count`；`src/feature-state.ts` 的 Workspace 投影在一次遍历里收集这些事实（spec 内容与体积预算、`TaskView.size` 的票行数、pending 票文件的 `stat` mtime、`Depends on:` 状态、spec 内路径的 `stat`、以及修复请求台账的 `checkCandidates`），状态输出只多一个 `hygiene: { count }`，不新增消息、推送或定时器。明细入口 `superagent_hygiene` 调用同一个 `deriveWorkspace` 并返回 `{ workspace, count, zombieDays, groups }`，因此计数与明细不会分叉：修复一条异常后，下一次读取两者同步变化（测试覆盖一增一减）。
2. **六组口径，每行点名。** `specOverBudget`（>200 行或 >8KB，给出两个维度的超出量）、`ticketOverBudget`（>60 行，给票号与超出量）、`danglingReferences`（不存在的票号、不存在的 feature、spec 里已删除的路径）、`zombieTickets`（pending 且超过阈值未变）、`shouldArchive`（`stage === 'done'`：最终票全 done 且整体评审是当前 pass，但未归档）、`unconvertedCandidates`（同类 `cause` + 文件 ≥3 次且无 `convertedTo`，来自 03）。每行都带 feature、票号、路径或文件，不出现「只有数字」的行；六组始终存在，可能为空。
3. **90 天阈值可配且边界严格。** 默认 `HYGIENE_ZOMBIE_DAYS = 90`，明细工具接受正整数 `zombieDays` 覆盖（非法值以可读错误拒绝）。判定用严格大于：正好 90 天未变按「未超」处理；只看 `Execution: pending` 的票，按票文件 mtime 计时，done / blocked 的老票不算僵尸。
4. **已归档 feature 退出巡检。** 归档后的 spec 与票是冷存、已出调度视野，不再被超预算 / 悬空 / 僵尸 / 该归档任何一组重复标记；巡检只在 `features`（未归档）上跑。
5. **只读且不打扰。** 巡检不写任何文件或台账、不发消息、不加定时器；`superagent_status` 只多一个整数，需要明细时人/领域主责主动调 `superagent_hygiene`。真实 Host 用例注册一个计数的假 `feishu_send_to_chat`，断言调用数不变、`notifications.json` 未变、Workspace 快照逐字节一致。
6. **测试。** `test/hygiene-sweep.test.ts` 覆盖六组形状与空组、超预算 spec / 票的点名与超出量、三类悬空引用、90 天边界与可配阈值、该归档、未转化候选（填 `convertedTo` 后移出）、计数与明细同步一增一减、只读（Workspace 与 DSH_HOME 快照）；`test/feature-state.test.ts` 覆盖投影里的 `hygiene.count` 与明细同源、归档 feature 不计入；`test/feature-state-tools.test.ts` 覆盖 `superagent_hygiene` 的注册、输出 schema 与非法阈值拒绝；`test/task-operations.test.ts` 覆盖 `TaskView.size`；`test/host/feature-state-route.test.mjs` 覆盖状态计数、明细六组、修复后同步归零且发送调用数不变；`test/host/host-i18n.test.mjs` 覆盖新工具的中英文文案。

#### 决策记录：经验池的两个注入点（process-hygiene/02）

1. **注入点 A（建票时，只读）。** `src/experience-injection.ts` 的 `rankExperienceRecords` 以票的写范围文件路径为主键、标题关键词为次键检索经验池：文件精确命中每命中一条记 2 分，标题相似度（ASCII 词 + 中文二元组 Jaccard）达到 `0.2` 才允许纯标题命中；结果按分数、文件命中数、`createdAt` 倒序、记录 id 稳定排序，上限 `EXPERIENCE_MATCH_LIMIT = 3`。每条含票号/请求号（`task`）与一句话结论（`resolution` → `suggestion` → `phenomenon`，压成单行并截断）。`superagent_task` 的 `bug_matches` 与 `report_bug` 接受可选 `files`（票的写范围），在结果的 `experience` / `experienceHint` 字段带出。
2. **无命中完全静默。** `renderExperienceHint([])` 返回空字符串；`report_bug` 的 message 只在 hint 非空时追加，因此不会打印「没有相关历史」这类噪声。测试直接断言 hint 为空且 message 不含标题行。
3. **不阻塞建票。** 经验池读取在票写入并重读之后执行，且由 `withExperienceTimeout` 限时（默认 250ms）。读取失败或超时只调用一次 warning 并返回空 hint，票照常创建；测试用永不 resolve 的读取 + 极短超时钉住这一点。
4. **注入点 B（排障时，不新增消息）。** 读路径把 `renderExperienceSummary` 的一句统计拼进**已有文案**：blocked 票追加到最后一条 `reasons`（数组长度不变）并接到 `need_you` 的既有 hint 后面；run 停止的 `dispatch-failed` / `needs-decision` 行追加到既有 `title` / `reasons` 文本。行数、消息条数和发送调用都不增加。统计口径是「同一组规范化文件」的同类记录数，`其中 M 次是 X` 是其中与当前 `cause` 相同的条数。
5. **`convertedTo` 是唯一凭据。** 「已由 X 修复」只取自 `RepairRequest.convertedTo`（结算时由领域主责填写，02 只读）：没有该字段就只写次数；读取端把多行/空白值归一为单行或 `undefined`，手改台账不会让读取失败。
6. **测试。** `test/experience-injection.test.ts` 覆盖 ≤3 条上限与排序、无命中空串、两种语言的 hint 与 `convertedTo` 子句、同类统计与超时；`test/task-operations.test.ts` 覆盖 `report_bug` 的注入与静默、超时仍建票、blocked 票与 run 停止文案的「行数/消息数不变」；`test/feature-schedulability.test.ts` 覆盖摘要经既有「票的问题」文案在 zh/en 下原样呈现；`test/repair-requests.test.ts` 覆盖 `convertedTo` 的读取与保留。
