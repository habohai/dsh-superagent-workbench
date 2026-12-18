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
| 大需求一次性做完风险高 | 每个 Task 一个临时 Worker，独立任务工作树，结构化 Report 后主控验收 |
| 执行过程需要人盯 | 显式 `/workspace-run` 后确定性循环；只在失败/需决策/需授权时停下 |
| 结束后没人做整体把关 | 所有 Task 完成后只做一次整体 review；Host 硬检查：没有当前 pass review 时 run 不算完成并主动催编排者，findings 转 needs-decision 进 need_you，中途失败不做 review；收尾摘要交给人 |

## 核心模型

- **Workspace**：需求目录，持有仓库 Worktree、`AGENTS.md`、`WORKSPACE.md`、`docs/`、`.scratch/<feature>/` 和上下文记录。
- **主控**：绑定 Workspace 的主会话。负责初始化、任务拆分、资源分配、Task Packet、Task 验收和集成，不直接写实现；该 feature 的整体 review 由编排者做，并由 Host 硬检查（见「整体 review 与收尾」）。
- **Worker**：一次临时 subagent 执行。只拿 Task Packet 和分配的上下文，返回结构化 Report，没有长期身份或语义记忆。
- **人**：决定最终 PR 与合并；显式触发 `/workspace-run`；需要接管 Workspace 或改变授权时由人操作。

## 设计原则

追求用更少的 token 完成更多、更精准的任务（token 有效比）；superagent 工作台是实现手段，不是目标。上下文、brief、Task Packet、Worker 输入只带必要信息，新功能的设计和验收都要过这一条。

## 能力

### Workspace 入口与面板

- 识别并校验现有 Workbench 布局；显式导入是只读检查，不修改现有仓库或文档。
- 创建最小 Workspace 布局并注册为 DSH 项目；支持 docs-only。
- 主会话绑定与显式接管：一个 Workspace 同一时刻只有一个主会话，一个 Session 可以拥有多个 Workspace。
- Worker（subagent-origin Session）永远不能成为主会话；Agent 工具不能替人接管，只能提示用户到面板操作。
- 新插件创建的 Workspace 标记为可自动初始化；导入/发现的既有 Workspace 标记为既有，不自动提示。
- 独立右侧栏页签：创建、导入、进入、释放 Workspace，展示初始化状态并提供重新初始化入口；面板只调用 Host 操作，不读文件系统。
- 页签顶部的「总控会话」入口：调用 `superagent-workspace` 的 `controller-session` action 确保并打开插件数据里唯一的常驻总控会话（不用人新建）；Client 通过 `readControllerSession` 校验返回的 `sessionId` 后用 `uiWorkspace.openSession` 跳转，导航不可用时显示不可点击提示。
- 「总控 run 权限」区：读 human-only `/superagent-authority` 命令的 `status` / `options`，显示持久 run 权限的状态、授予者 / 时间与范围（命令选的范围也显示在这里），可选「全部 feature」或按 `.scratch/` 下已知 `(workspace, feature)` 勾选后 `grant`，在 active 时 `revoke`；文案全部来自 `src/client/messages.ts` 的 zh/en 字典。
- 「待你处理」区块：绑定 Workspace 的主会话里，页签读取只读 `need-you` 并渲染当前 Workspace 的 person 阶段票；每行有票号、标题、等待类型（`blocked` / `failed` / `needs-decision`，`blocked` 与 `failed` 共享 `waitsFor: blocked`，由 `execution` 区分；`review` 是 Host 自动集成的中间态，不作为 person 行出现）、等待文案和打开绑定主会话的入口（`uiWorkspace.openSession`）。无待办时只渲染一行安静空态、不显示计数徽标；Client 没有导航能力时渲染不可点击提示而非死按钮。区块文案全部来自 `src/client/messages.ts` 的 zh/en 字典。
- 面板、页签、初始化范围名称/描述、客户端错误和面板 Host 操作错误跟随 DSH 全局语言（zh/en；其他语言回退英文）；Host 命令错误保留原始英文 message，en 显示原文、zh 显示中文说明。
- 工具/参数 description、skill description 和命令 description 在插件加载时读取 DSH settings 的 `locale.preference` 选择 zh/en；切换语言后重启 DSH 生效。skill 正文、工具结果/错误与非面板 Host 错误仍为英文。
- 在 Web 与 DSH Desktop 上，面板自动打开检查与挂载/切换会话的只读 `overview`、`init-status`、`need-you` 走可选 `webServer` 注册的只读前缀路由 `GET /superagent-workbench/api/read`；route 只接受 `overview`、`init-status` 与 `need-you`，按请求中的当前 Session id 解析 live Agent（不创建 Agent），复用 `WorkspaceOperations` / `InitOperations` / `TaskOperations` 的现有读取且不写状态；`need-you` 调用 `TaskOperations.needYou`，要求当前 Session 是该 Workspace 的绑定主会话，返回 `{ workspace, tasks }`（跨 feature 的 `stage === 'person'` 票）且不接受 path。自动打开与面板仍共享 overview store 和一次 attach 读取，只读读取不产生 `command/run`。Client 只在 HTTP(S) origin 或 DSH Desktop 应用 origin `dsh-app://app` 上建立同源读 transport：Web 用同源 HTTP(S) fetch，Desktop 用同源 fetch 经 Desktop 的 `dsh-app` 协议桥转发到已认证 Host；其他 origin（`file:`、`data:` 等）不建立 transport。`webServer` 缺失、route 未注册/不可用或传输失败时，Client 回退到现有 `superagent-workspace` 会话命令（base-only Host 行为不变），`need-you` 也同样经该命令的 `need-you` action 回退；认证失败、无效请求、Session 不在线等真实错误直接显示、不回退。写操作（创建/导入/进入/接管/释放）与 `init-claim`/`init-select` 仍走会话命令并保留命令记录；全局 Workspace 列表仍对整个插件可见，未按当前 Session 过滤。
- 会话时间线中保留的 `superagent-workspace` 写命令（创建/导入/进入/接管/释放）与 `init-claim`/`init-select` 记录使用 `conversation.chat.commandview` 槽位按命令名注册的自定义行，只改 Client 展示：标题为本地化「Superagent 工作台」，摘要按 action 给出，成功/运行中/错误/坏 JSON 均有可读回退且不把原始单行 JSON 当作默认摘要；每行的原生 button 可键盘展开/收起，展开后显示操作说明、格式化请求 JSON 与格式化返回 JSON。另按 `superagent-authority` 命令名注册 `AuthorityCommandRow`，用本地化摘要展示授予 / 撤销记录；未注册其他命令的视图，不改变命令输入/输出、错误信封、记录内容、写/claim 路由与只读远程通道；Client 仍不导入 DSH Client runtime 包。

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

- 可选、仅人触发：spec 前由人显式 `/workspace-grill-with-docs` 启动；不做强制闸门，不拦 `/workspace-implement-spec`，模型与 Worker 都不能调用。
- 运行在绑定 Workspace 的主会话；未绑定即停止并提示从面板进入。一次只处理一个 feature：唯一自动定位、多个列出供人选择、没有就问 feature 名；结束时创建缺失的 `spec.md` 骨架（`Status: draft`，不改已有 Status）。
- 先读 `AGENTS.md`、`WORKSPACE.md`、`GLOSSARY.md`、`docs/prd.md`、`docs/design.md`、`docs/notes/context.md`、`docs/adr/*`，已有 spec 与票按需读；文档只读一次，提问引用章节不复述原文；代码事实按需派 subagent 查。
- 复用全局 `grilling` 与 `domain-modeling`；任一不可用时，缺失部分按内嵌精简 fallback 执行：设计树、逐轮 frontier、每题附推荐答案、frontier 为空才结束；术语看 `GLOSSARY.md`，必要时提议 ADR。
- 人对人的问题一次一个：feature 选择、feature 命名和每道 grill 问题都通过 DSH 原生 `ask_user_question` 卡片提问，一次调用只带一个问题；卡片带清晰 header，推荐答案放第一项并标 `(Recommended)`/`（推荐）`，有意义的备选附 tradeoff 说明。卡片返回的 `selected`/自定义回答才是人的回答，跳过（`selected` 为空且无 `custom`）或 pending 不算确认。全局 `grilling` 的纯文字 Q1/Q2 格式与此冲突时，以本 skill 的卡片规则为准；`ask_user_question` 不可用时回退原有的文字提问协议。subagent 只并发互不依赖的问题，回答只是事实或意见，写入 Context 只能是 `agent-inferred` + `pending`，人的回答才是 `human-confirmed`。
- 未决题生命周期：跳过或 timed pending 当下就把问题与未决原因（skipped，或尚未回答的 timed pending）写进 `spec.md` 的 `## 未决问题`，只写问题与原因，不写选项、推荐或问答过程，也不写成已确认的 Context record。不立刻重问，继续其余互不依赖的 frontier（依赖它的分支继续等待）；收尾前把仍未决的题各再问一次，仍无答案则保留；下次显式 `/workspace-grill-with-docs` 先复问这些题，回答后把决定写入「决策 / 非目标」并移除该项。默认 blocking 模式不产生 pending，只有 timed preset 会；pending 不是答案、原卡仍可回答，迟到回答按答案结算，到收尾仍未回答按未决处理。还有未决题时不宣称达成共识。
- 每轮人确认后立即把决定追加到 `spec.md` 的「决策 / 非目标」，并把当轮确认的冲突追加到「对既有文档的影响」（冲突对象、判断与修改建议）；结束时通过 `superagent_context` 记录影响执行的 `human-confirmed` 决定并提示下一步；不自动改 `docs/prd.md` / `docs/design.md`，GLOSSARY/ADR 按 domain-modeling 即时更新。
- 不保存问答过程、不建 `grill.md`；与初始化范围 2 相互独立，不改初始化、`/workspace-run` 或旧插件；结束时提示下一步：用 `/workspace-to-spec` 整理 spec，再用 `/workspace-to-tickets` 拆票，然后 `/workspace-implement-spec`。

### 本地工作流（`workspace-to-spec` / `workspace-to-tickets` / `workspace-implement-spec`）

- 三个 skill 由插件自带、仅人类可调用（`userInvocable: true`、`modelInvocable: false`），并加入 Worker 的插件 skill 禁用列表；provider 保持 `dsh-superagent-workbench`，描述随 `localizeHostText` 走中英文。插件不注册外部短名，也不需要安装 Matt Pocock skills；全局 `grilling` / `domain-modeling` 仍可选复用。
- `workspace-to-spec`：选择一个 feature（唯一自动定位，多个列给人选，没有则问名并建目录/spec 骨架），只综合当前对话、工作区文档、已有 `spec.md` / tickets 和 grill 结论；补全缺失的 Problem Statement、Solution、User Stories、Implementation Decisions、Testing Decisions、Out of Scope、Further Notes。保留已有「决策 / 非目标」「对既有文档的影响」「未决问题」及已确认决定，只补缺失不覆盖；无法从现有材料得出的事实标 `待补`/未决，不编造、不把未确认推荐写成决定、不自动改 `docs/prd.md` / `docs/design.md`；不重新访谈（除 feature 选择外不发 `ask_user_question`）、不存问答过程、不建 `grill.md`；结束时提示 spec 路径与下一步 `workspace-to-tickets`。
- `workspace-to-tickets`：读 spec 与现有 tickets；spec 缺失即停止并提示先 `workspace-to-spec`。拆票前先展示方案——每张票的标题、`Blocked by`、交付范围、切片粒度——经人明确确认或调整后才写本地文件，不直接落盘；切成可端到端验证的垂直小切片，按依赖上游编号并保留 `Blocked by`。一票一文件写 `.scratch/<feature>/issues/NN-*.md`，用插件 Task 票格式（What to build / Blocked by / Status / 可勾选验收）；不创建/关闭父 issue、不建 Task worktree、不派 Worker、不启动 run；写完后提示 `workspace-implement-spec`。
- `workspace-to-tickets` 本身只看本地文件：不调用 Gitee API、不创建 Gitee 工作项/PR、不读写外部 issue tracker、不需要 Gitee 凭据；本地 `.scratch` 是唯一 tracker。
- `workspace-implement-spec` 是 `workspace-run` 的薄别名：不是第二套 orchestrator、run store、Worker 调度或 review 路径，而是读取同目录的 `workspace-run.md` 并走同一套 `superagent_run` 循环、状态、租约、集成与 review。Host 在 `workspace-run-operations` 的显式调用判断里同时接受 `workspace-run` 与 `workspace-implement-spec`（skill-invocation 事件，或用户消息首行 `/workspace-implement-spec` 命令形式），仍是一次消费一次；`/workspace-run` 保持可用。
- spec 的 `## 未决问题` 非空时，`workspace-to-tickets` 与 `workspace-implement-spec` 先列出每条未决项及其影响范围，由人明确确认后才继续（也可拒绝或先回 `workspace-grill-with-docs`）；这不是硬闸门，不宣称达成共识，也不在本 feature 里结算或移除未决项。

### Bug 反馈（`workspace-report-bug`）

- 仅人类可调用（`userInvocable: true`、`modelInvocable: false`），并加入 Worker 的插件 skill 禁用列表；provider 保持 `dsh-superagent-workbench`，描述随 `localizeHostText` 走中英文。模型和 Worker 都不能自建 bug 票。
- 一次只处理一个 feature，票写入 `.scratch/<feature>/issues/NN-*.md`；票头带 `**Kind:** bug` 与 `**Regression of:** <feature>/<NN>`。`Regression of` 指向的 Task 必须存在且 `execution` 为 `done`，否则 Host 拒绝并说明原因；追溯不到时允许显式「无」，但必须同时记录发现来源（谁、何时、何处）。
- 票内记录现象、复现步骤、期望与实际、原 Task；新票固定 `Status: ready-for-agent`、`Blocked by` 为空，直接进入 `/workspace-run` 的可派发前沿。原 `done` Task 状态不变，不重开、不改写。
- 建票前用 `superagent_task` 的 `bug_matches` 列相近票：同 feature 且 `Regression of` 相同的票优先，其次按标题/现象文本相似度；只提示，由人决定新建还是追加，不阻断建票。
- skill 资产内置插件自己的精简诊断协议：复现（最小化步骤）→ 定位层级（配置/契约/实现/环境）→ 根因假设 → 最小验证 → 定修复范围。诊断不是硬闸门，不依赖也不引用外部诊断 skill；结论写进票，供后续 fix Task 共用。
- fix Task 的 Task Packet 对 `Kind: bug` 票自动附带同一份诊断协议（含协议引用与五步）与显式回归验证要求：done Report 的 `verification` 必须同时有 `reproduction:`（复现步骤与修复前结果）和 `post-fix:`（同一复现步骤修复后的结果）两条。集成在合并前校验，缺任一条即拒绝并逐条说明缺什么，保留 task worktree/task branch 与票面现场；`set_execution done` 同样拒绝。普通 Task 的 Packet 与执行状态机不变。
- 默认只在本地建票：不写 `docs/bugs/`，建票时不调用任何外部 tracker。人显式要求推送时，主会话调用 `superagent_task` 的 `push_issue`（参数 `feature`、`task`，多仓库时加 `repo`）：Host 从该仓库 worktree 的 Git remote 识别 Gitee（优先）/GitHub/GitLab 与 `owner/repo`，覆盖 `git@host:owner/repo.git`、`ssh://git@host[:port]/owner/repo.git`、`https://host[/group/subgroup]/repo.git` 等 SSH/HTTPS 形态。
- 推送按 `platform + owner/repo + number` 幂等：票头已有同仓库 `External` 时更新该 issue（PATCH/PUT 标题与正文），没有才 `POST` 创建；成功后把 `**External:** <platform>:<owner>/<repo>#<number> <url>` 写回票头，不同仓库可保留多条。重复推送不产生重复 issue。外部 issue 只是协作出口，本地票仍是唯一事实源。
- issue 标题取票标题，正文只映射现象、复现步骤、期望与实际、原 Task（`Originating Task`），不读 Workspace 其他文件、Worker Report 或 Context，避免泄漏无关内容；渲染时对当前 token 做一次替换脱敏。
- 凭据先走 DSH `ctx.credentials`（托管文件优先，随后启动环境 / 项目 `.env` / harness-home `.env`），再读进程环境（`GITEE_TOKEN`、`GITEE_ACCESS_TOKEN`、`GITHUB_TOKEN`、`GH_TOKEN`、`GITLAB_TOKEN`、`GLAB_TOKEN` 等），最后回退到本机已登录的 `gitee auth token` / `gh auth token` / `glab auth status --show-token`。token 只放请求头，不写入仓库、票、Report 或日志；401/403/404/422/429 分别说明凭据被拒、缺 issue 写权限、仓库不可见、payload 无效或限流，任何失败都不报成功。
- 推送不关闭、不重开、不添加标签/指派或修改外部 issue 状态，也不调用 Gitee/GitHub/GitLab 工作项 API；只创建或更新已记录的 issue 标题/正文。`done` Task 状态不变，最终由人确认修好并关闭 bug。
- 关闭（外部 issue）：只在 `superagent_review` 收尾后由人显式授权，通过 `close_issues` 执行。收尾整体列出仍未修复的 bug 票（票号 + 标题 + `Regression of` 原 Task，不逐票提醒）与挂在本地已修复（`done`）bug 票上的可关闭 issue；不做 bug 数量统计，不新增阻塞发布标记。`close_issues` 只接受收尾列出的可关闭 selection 或人明确同意的整批 `closeAllCloseable`，未修复 bug 票上的 issue 一律跳过；授权前不发任何外部写请求。Gitee/GitHub 用 `PATCH /issues/<n>` `{ state: "closed" }`，GitLab 用 `PUT /issues/<iid>` `{ state_event: "close" }`；成功后票内 `## Executions` 追加 `external-close:<platform>:<owner/repo>#<n>` 引用，失败写 `external-close-failed:` 与原因。已记录 `external-close:` 的 issue 不再二次请求，重复执行幂等。
- 导入（外部 → 本地）：`superagent_task` 的 `import_issue_preview` 接受 Gitee（优先）/GitHub/GitLab issue URL 或 `<owner>/<repo>#<number>`；短引用用 `repo` 指定仓库 worktree，Host 从该 worktree 的 Git remote 识别平台与 host。解析结果包含 `platform`、`owner/repo`、正数编号，非法 URL、pull/merge request、缺编号、未知 host、缺省 short 引用都在发请求前拒绝并说明原因。
- 读取只走 GET：Gitee/GitHub 为 `/repos/<owner>/<repo>/issues/<n>`，GitLab 为 `/projects/<url-encoded owner/repo>/issues/<iid>`，评论分别为 `/comments`、`/notes`。凭据复用 `push_issue` 的 resolver（DSH 凭据存储/环境层，再回退 `gitee`/`gh`/`glab` CLI），token 只进请求头；默认只取首帖，`includeComments: true` 才追加评论，标题/正文/作者和评论都会对当前 token 脱敏，正文超长会截断。预览返回内容绑定的 `approvalToken`，不写任何文件；已导入的 issue 只报告已有票，不重复拉取。
- 主控预判：必须返回 `yes` / `no` / `needs-more-info`、非空 reasoning、至少一个具体代码/文档引用（如 `src/task-tools.ts:517`、`docs/DETAIL.md`）；只复述 issue 标题/正文的 verdict 会被拒绝。Host 不替人判断，verdict 只作为写入内容的一部分。
- 写入闸门：`import_issue_apply` 只有 `confirmed: true` 且带 preview 的 `approvalToken` 才写；写前重新 GET 并校验 token，外部 issue 内容变化即拒绝（要求重新预览）。`yes` 用 `report_bug` 一次写入带 `**Kind:** bug`、`**External:** <platform>:<owner>/<repo>#<number> <url>` 和 `## Import verdict` 的本地票；未知原 Task 时 `Regression of: 无`，发现来源写外部 issue，已知 done Task 时可指定。`no` 写 `.scratch/<feature>/wontfix/<platform>-<owner-repo>-<number>.md`，记录理由、引用、外部 issue 身份与正文，不建票；`needs-more-info` 不写。
- 幂等与只读：workspace 级扫描所有 `.scratch/*/issues` 的 `External` 与 `.scratch/*/wontfix` 记录，同一 `platform + owner/repo + number` 只报告已有票/记录，不重复建票或记录；已有 wontfix 记录时 `yes` 被拒绝并要求人先处理该记录。导入绝不添加标签/评论/指派、不关闭/重开或改状态，也不调用工作项 API。

### 上下文

- `docs/notes/context.md` 使用人类可读、机器可解析的稳定记录格式：稳定 id、日期、来源/作者、来源性质、状态、影响范围、决定/问题、未决问题、取代关系、链接。
- 权威规则：`已确认` 只能来自人确认；agent 推断只能是待确认或已取代；人确认记录不能被 agent 推断记录取代；历史只追加，不删除。
- 串行化 + 原子写入，避免并发丢失更新；旧 Workspace 已有文件时只追加或按取代规则更新，不覆盖无关正文。
- context brief：绑定主会话在进入/激活 Workspace 时注入一次，≤500 token；含仓库/当前分支、关键文档与完整索引指针、最近最多 5 条上下文记录；不含 PR 状态、聊天流水或 Worker 内容。
- 同一 (Session, Workspace) 只注入一次，Host 重启/恢复后不重复；注入不唤醒会话、不改变工作目录；Worker 永不接收。
- `superagent_context_brief` 可按需读取同一份规则生成的 brief。

### Task 与 Worker

- Task 复用 `.scratch/<feature>/issues` 的票；triage `Status` 永不改动，插件只追加 `Execution` / `Worker` / `Reports`、`## Executions` 区，以及人显式推送或导入时写入的 `External`。
- 执行状态：`pending / running / review / done / blocked / needs-decision / failed`；`review` 与 `done` 明确区分，`Worker` 字段在运行时指向活动 Worker、空闲时为 `none`。
- 旧票缺少执行字段时按 `pending` 处理；`Blocked by` 支持票号、feature 限定 id 或唯一标题，未解析/歧义的阻塞项使任务不适格并报告。
- Task worktree：`<workspace>/.scratch/<feature>/worktrees/<NN>-<slug>/<repo>`，每仓库一棵，分支 `task/<feature>/<NN>-<slug>`，从创建时需求 HEAD 建立，不 fetch/rebase/push。
- 创建前检查需求 Worktree 干净（含未跟踪，忽略规则除外）；不干净就拒绝，不 stash/提交/reset。
- Task Packet 五块校验：任务契约、逐 repo 资源、仅人确认的事实、权限与工具、交付契约；不建持久化文件，Worker Session log 是实际输入记录。
- Worker 通过官方 subagent `spawn` 非继承启动，cwd 为任务根目录（只读 Task 为 Workspace 根）；初始输入只含 Task Packet。
- Worker 工具/skill 由 Task Packet 决定，经官方 `tools.restrict`/`guard` 限制；插件任务/上下文/初始化/编排工具对 Worker 禁用，`structured_output` 保留；Worker 不能写票或 Context。
- Report：`done` 必须有非空验证证据；非 `done` 必须说明原因与已完成部分；写 Task 的 `done` Report 还必须在 `commits` 中列出至少一个 commit SHA，供集成校验；无效或缺失 Report 记为 failed，不伪造成功。
- Worker 指引写在每个 Task Packet 的 Delivery contract 规则（全局生效）：Worker 只跑与本次改动相关的测试加 build/typecheck，不再要求全量；Report 的 `verification` 必须写实际执行的命令与结果。Host 不解析、也不重跑 Worker 的命令。
- Worker `done` → 票进入 `review`，其余状态映射为对应执行状态；Report 追加在 `## Executions`，不覆盖票上其他内容。
- Report 可选的结构化 `needs`（`answer` / `review` / `blocked`）写在对应 `### Execution N` 的 `- **Needs:**` 行（缺省不写）；Host 校验 `needs` 与 `reportStatus` 的映射（`done` → `review`、`needs-decision` → `answer`、`blocked`/`failed` → `blocked`）以及当前执行状态（只能处于 `running` 或映射后的状态；`done` 票不重开），冲突时拒绝写入并说明原因。老票没有 `needs` 时按执行状态推导，不回填。
- `need-you` 没有第二份存储：`src/task-stage.ts` 的纯函数从执行状态、最新 Worker Report 状态与 `needs` 按固定顺序（`done` → ended；`pending` / `running` 先行排除出 person；再 `answer` → `blocked`）推导 `person / working / idle / ended`。`review`（Worker done 后待 Host 自动集成的中间态）不是 `person`，派生为 `working`：`done` Report 状态或 `needs: review` 都不再产生「等人验收」的 person 行；`need_you` 只列 `blocked` / `failed` / `needs-decision` 与编排者失败。run 因其他原因停下时，finalize 把仍处 `review` 的票转 `blocked`（`Execution` 改写，Report 与现场保留），这些票随后进入 `need_you`。`superagent_task` 的 `need_you` action 只读遍历当前 Workspace 所有 feature，返回 `stage === 'person'` 的票（`id`、`title`、`feature`、`waitsFor`，以及 `execution`）且不改变任何状态。同一个查询也经只读 HTTP route 的 `need-you` action 和 `superagent-workspace` 会话命令的 `need-you` action 暴露给工作台页签，结果同为 `{ workspace, tasks }`；这些读取入口没有写路径。

### 集成与清理

- **Workspace 串行集成队列**（`src/integration-queue.ts`）：每个 Workspace 根路径一条持久队列，状态在 `$DSH_HOME/data/dsh-superagent-workbench/integration-queue.json`（`{ version: 1, workspaces: { <workspace root>: { requests: [...] } } }`，每个 Workspace 的 `requests` 按提交顺序 FIFO）。每个请求记录 `id`、`kind`（`worktree` | `integrate` | `verify`）、`workspace`、`feature`、`task`、`submitter`（提交它的 Session id）、`status`（`queued` | `running` | `done` | `blocked` | `failed`）、`attempts`、`result`、适用时的 `repos` / `closeout`，以及 `createdAt` / `updatedAt` / `startedAt` / `finishedAt`。写入沿用串行读改写 + 临时文件 + rename（与 run/grant store 相同），并发提交不丢更新。
- 入队范围 = 建 task worktree → 集成 merge → 集成后验证三段：`superagent_task` 的 `create_worktree` / `integrate` 与 run loop 的 worktree 创建、集成（内含集成后验证）、验证重跑与 closeout 都提交队列请求。run loop 提交后不等待：它继续调度其它就绪 Task；当没有 in-flight Worker、只剩队列请求时，run 记录 `status: "waiting-integration"`（`runs.json` 持久化，`progress.pending` 记录待处理的 request id），释放该 feature 的活动租约并返回，grant 保持 `started`。相同的 `(kind, feature, task, repos, closeout)` 请求在 `queued` / `running` 时再次提交会加入现有请求；已完成的 `integrate` 结果再次提交直接返回同一结果（不会二次 merge）；`blocked` / `failed` 的请求不被复用，重试会新建请求。
- 异步唤醒：队列请求进入终态后，Host 按请求的 `submitter` 找到 `waiting-integration` 的 run，给该编排者 Session 发消息（`subagents.sendMessage`，从主控所在的 subagent 树发出，已结束 turn 的编排者会被冷恢复）；消息带上 grantId，编排者据此再调 `superagent_run action start`（同一 grant）继续。`waiting-integration` 期间 grant 不作废，只有 run 到达 `completed` / `stopped` 才在 finalize 时 `revokeRunGrant`。run 记录持久化 `plan` 与 `progress`（累计 summary、attempts、launched、pending 请求、closeout 等），恢复后沿用同一 plan 继续；挂起时 OrchestratorScope 保留；Host 重启时插件挂载从 `run-grants.json` 的持久 grant 重建每个编排者 Session 的 scope（grant 的 `orchestrator` 字段是身份判据，匹配的 run 记录补回委派 `plan`），每次 `agent/created` 冷恢复也在 Worker 工具可见性/策略监听器之前调用 `restoreOrchestratorScope` 重新确认角色，因此恢复后的编排者仍受白名单约束、不会被当成普通 Worker。
- 幂等：应用结果前先从 `progress.pending` 移除已终态的 request，再记录票面/Context/结果；同一段挂起只发一次唤醒（`progress.wokenRequestIds`）；重复唤醒或重复 `superagent_run start` 只继续同一状态机，不再次提交同 key 请求、不重复 merge（队列复用已完成的 `integrate` 结果）也不重复派 Worker（`launched` 与票执行状态）。主控自己 `start` 的直连路径不唤醒别的会话：它在挂起处等待队列结果（同样写入 `waiting-integration`），再在当前调用里继续。
- Host 后台消费者每 Workspace 一个、一次只认领并执行一个请求：`queued -> running` 时 `attempts + 1`，执行完写 `result` 与终态。它不创建也不占用模型 Session：用内部 Workspace 解析 principal（不经主控/编排者绑定）调用同一套 Task / worktree / 集成操作。同一队列内请求严格 FIFO 串行，因此不会并发 merge。
- 重启可接：插件加载（`queue.start()`）时把上次遗留的 `running` 请求重置为 `queued`（`attempts` 保留，下一次认领再加 1）并继续消化 `queued`；终态请求留在队列文件里。
- 失败隔离：请求抛出异常记为 `failed`，`result.failure` 写可读的 `name` / `code` / `message` / `details`；`integrate` 返回 `blocked` 的请求记为 `blocked`。消费者写完终态继续下一条请求。`integrate` / `verify` 的 `failed` 请求会还原成原来的错误抛出；`blocked` 的 `TaskIntegrationResult` 原样返回，其票面 `## Executions`（`reference: integration:<task>`）写明可读失败原因并保留现场。`dirty-task-worktree` / `no-new-commits` 等合并前闸门仍按原语义让票停在 `review`。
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
- 验证失败 blocked 后，下一次显式 `/workspace-run`（新 grant）先只重跑验证：从 Worker Session log 恢复 Task Packet，不重派 Worker、不再 merge。通过则 `blocked -> done` 并清理任务 worktree/分支；仍失败则继续 blocked 并停止。`TaskOperations.setVerificationState` 是验证闸门专用的 `blocked -> done` / `done -> blocked` 转换，不开放为模型工具动作。
- 成功集成并验证后任务转 `done`，清理干净的任务工作树/分支；有未提交内容或清理失败则保留现场。
- `blocked` / `needs-decision` / `failed` 不做自动清理；不做每题独立 code review；不 git push、不创建 PR、不合并主干。

### `/workspace-run` 编排

- `workspace-run`（以及薄别名 `workspace-implement-spec`）是仅人类可调用的 skill（model-invocable=false）；必须显式 `/workspace-run` 或 `/workspace-implement-spec` 才能启动，一次只处理一个 feature，多 feature 必须先选定。
- 主会话提交计划后由 Host 确定性调度：按票号顺序找就绪 frontier，默认并发 3，受 `worker.maxConcurrent` 与 DSH subagent 容量约束；本 Host 内跨所有 run 的活跃 Worker 总数还受 `worker.globalMaxConcurrent`（默认 6）约束，超过全局上限的派发进入 FIFO 队列（不报错），run 记录 `waitReason` 并在结果 `warnings` 写明等待原因；每个 Task 同时最多一个活动 Worker。
- 固定顺序：读任务图/就绪 → 检查需求 Worktree → 创建任务工作树（入 Workspace 串行集成队列）→ 生成并校验 Task Packet → 启动 Worker → 收 Report → 主控验收/集成（入同一队列；提交后不等，无其它工作时 `waiting-integration` 挂起再由 Host 唤醒）→ 更新票和 Context record → 下一个。
- 非 `done` Report 后最多自动重派一次，且只在主控**预授权有界 repair** 时生效：只允许补已确认 Context fact 引用和/或重新确保既有 Task worktree，不能改变 scope/验收/权限/仓库/只读标记/写边界；无可用 repair 或需要新授权即停止。
- 停止条件保留现场：任务最终 `blocked`/`needs-decision`/`failed`、需要改 scope/验收/权限、没有就绪任务但仍有未完成、或无法在现有授权内修复；集成后验证失败也会停止（`stopReason: verification-failed`）。
- 每个 Task 结果追加一条 agent 推断、待确认的 Context record；不写实现、不提 PR、不 git push、不合并主干。
- run 与 recovery 共享 feature 级活动租约，key = Workspace 根路径 + feature（`workspaceRunLeaseKey(root, feature)`，格式同 `workspaceRunStateKey`），持久记录在 run state 的 `leases[<key>]`（`{ id, kind: run | recovery, holder, acquiredAt, heartbeatAt, heartbeatCount }`，沿用同一串行读改写 + 临时文件 rename）：租约有效 = 持有者 Session 在 `ctx.agents` 中仍活跃 **且** `heartbeatAt` 未超过 `run.heartbeatTimeoutMs`。同一 Workspace 的不同 feature 可并行；同一 feature 的 live run 期间 recovery 与重叠 start 被拒绝。旧版本写入的 `leases[root]` Workspace 级记录仍被兼容读取：有效时阻挡该 Workspace 的每个 feature，陈旧时随 feature 获取被回收并写明原因。持有者已不在（重启/会话释放）或心跳超时的旧租约可被回收，`warnings` 写明原因（旧 holder / 旧心跳时间 / 超时值 / holder 是否 live）。`activeRuns` 也按 feature key 记录，stop / 清理不会串到同一 Workspace 的另一 feature。进程内 Map 仍做同实例互斥，但不再单独决定租约有效性。

### 停止：柔和停与硬停

- 人可随时停：`superagent_run` 的 action `stop`（参数 `mode: "soft" | "hard"`，省略即默认 `soft`），或面板中的停止区（柔和/硬两种模式显式可选，默认柔和）。面板命令 `superagent-run`（`{ action: "stop", mode?, feature? }`）与工具 action 调用同一个 `operations.stop`、同一套拥有者/祖先校验。同一 Workspace 有多个 feature 的 run 同时活跃时，stop 必须给出 `feature`；省略会以 `feature-required` 拒绝并列出活跃 feature（只停指定 feature，不影响其它 feature 的 run）。
- 循环在**每轮和每次等待前**检查停止信号（显式 stop 请求或调用方 abort signal）；观察到后停止派发新 Task、结束循环并 `finalize`，`finally` 释放该 feature 的租约。
- 柔和停（默认）：不再派发新 Task；在跑的 Worker 不被打断、照常跑完并收 Report/集成，然后 run 以 `stopReason: "soft-stop"` 结束。
- 硬停（显式）：对在跑的 Worker 用调用方 live Agent 的 `{ kind: "ancestor" }` 权限调用 `ctx.subagents.interrupt` 取消其 activation；每张在跑的票 `running -> blocked`，追加一条 blocked 执行记录，worktree、任务分支提交与现场保留，**不写 `failed`**。run 以 `stopReason: "hard-stop"` 结束。尚未发布的派发看到 hardStop signal 也记 `blocked`。
- run 因其他原因停下（`stopped`：柔和停 / 硬停、另一张票 blocked / failed / needs-decision、容量耗尽、无就绪任务、集成失败等）时，finalize 把 feature 中仍处 `review` 的票转 `blocked`（Worker Report 与现场保留），在结果 `warnings` 里逐票写明；这些票随后进入 `need_you`，由人决定继续还是结束。
- 权限：只有 run 的拥有者（发起 `start` 的会话或编排者）或其创建祖先链上的 live Agent 可以 stop（主控是编排者的父，经祖先链授权；面板以命令接收 Session 为 actor）。越权调用抛 `stop-not-authorized`，不取消任何 Worker；Worker 仍不能调用 `superagent_run`。
- stop 不自动续跑：run 终态后其 grant 照旧作废；下一次 run 需要新的显式 `/workspace-run` 授权。硬停留下的 `blocked` 票与任务分支提交保留，供后续 run 续跑。

### 编排者会话与 run grant

- 主控的 `superagent_run` action `delegate`（`feature` + `plan`）签发一张持久 run grant 并派生一个编排者子 Agent 会话后立即返回（`orchestrator` Session id、`orchestratorName`、`grantId`、`authorizedBy`）；主控的 turn 随即空闲，可继续与人对话。`issue` + 主控自己 `start` 的同步路径仍保留；`start` + 绑定编排者的 grantId 是编排者路径。
- grant 记录 `{ id, workspace, feature, authorizedBy, orchestrator, issuedAt, expiresAt, status, invocationSeq?, startedAt?, startedBy?, revokedAt? }`，保存在 `$DSH_HOME/data/dsh-superagent-workbench/run-grants.json`（串行读改写 + 临时文件 rename）。同一 feature 同时只允许一张有效 grant；未启动 24 小时过期只阻挡尚未启动的 run；run 进终态在 finalize 时作废；`issue`/`delegate` 消费主会话日志里最近一条显式 `/workspace-run` / `/workspace-implement-spec` 调用。
- 编排者由官方 `spawn` subagent 创建（`name`、`childId` = grant.orchestrator、`parent` = 主控、`cwd` = grant 根路径、`delivery: caller`），`origin: subagent`、delegation depth 1；一次 run 一个、与 grant 一一对应，run 结束（激活结果落定）后释放编排者角色。命名 `orchestrator-<feature-slug>-<grantId 前 8 位>`；preset 继承主控当前 preset（不传 `agentPreset`）；模型路由继承主控当前模型（不传 `agentOptions`）；初始 prompt 声明 `Superagent Run Orchestrator` 并给出 grantId 与唯一启动动作 `superagent_run action start`，不把 plan 交给模型改写；run 全部完成并集成后，由编排者用 `superagent_review` 的 `status` / `record`（可写 findings 文本）/ `auxiliary` 做该 feature 的整体 review。prompt 说明这是 Host 硬检查，而不是只靠 prompt 提醒。
- 编排者调用的是同一个 `superagent_run` Host 循环（同一份 `createWorkspaceRunOperations`）。`delegate` 把主控的 Task Packet plan 克隆后存入 `OrchestratorScope`；编排者 `start` 省略 plan 时使用它，传入不同 plan 抛出 `invalid-plan`（不能改 goal / acceptance / nonGoals / permissions / repos / facts / readOnly / 写边界）。run state 的 `mainSessionId` 是 `authorizedBy` 的主控会话，`owner` 记录编排者 Session（主控自己 `start` 的 run 记为发起主控会话）。run 记录还带 `heartbeatAt` / `heartbeatCount`：run 循环按 `run.heartbeatIntervalMs` 用 `store.run` 串行写 run state，并同时刷新 feature 租约心跳；run 进入终态后停止心跳并释放租约。
- 显示时区与格式：`src/time-display.ts` 的 `resolveTimeDisplay(ctx, agent)` 从 `ctx.sessionQuery.readSession(agent.id)` 读取最近一个 `turn/start` 之后（含该事件）的 `user/message`，收集 `source.kind === 'user'` 的 `source.clientTimeZone`。唯一有效（`UTC` 或 IANA Area/Location，按 `Intl` canonicalize）时用它；缺失、多个不同值或无效时回落。回落优先读 `ctx.get('loader')` 中 state 为 ACTIVE 的 `@deepseek-ai/dsh-time-context` 条目的 `fiber.effectiveConfig.timeZone`（该插件不暴露 service；这是 Cordis 公开 loader 与 Fiber 的公开读取，与其它 DSH 插件一致），读不到或无效时用 `new Intl.DateTimeFormat().resolvedOptions().timeZone` 进程时区。`formatDisplayTime(iso, zone)` 用 `Intl.DateTimeFormat('en-US', { timeZone, year/month/day/hour/minute/second, hourCycle: 'h23', timeZoneName: 'longOffset' })` 输出 `YYYY-MM-DD HH:mm:ss +HH:MM (IANA zone)`，时区名取 `formatter.resolvedOptions().timeZone`；未硬编码任何偏移，无法解析的时间串原样返回。`superagent_run action status` 的 `message` 对 `heartbeatAt`、`startedAt`、`updatedAt`、`stoppedAt` 全部调用同一 formatter（并新增 `Run times: started …; updated …[; stopped …].` 行）。`runs.json` 与工具结果的结构化时间字段（`run.startedAt` / `updatedAt` / `stoppedAt` 等）保持原 ISO UTC 值，不做任何改写。
- 编排者权限是角色白名单（`worker-policy` 按正式 Session id 判定，Worker 的策略不变）：`superagent_run`（`start`/`status`/`stop`）、`superagent_task`（`list`/`need_you`/`readiness`/`set_execution`/`append_report`/`create_worktree`/`cleanup_worktree`/`integrate`）、`superagent_task_packet`、`superagent_worker`、`superagent_review`（仅 `status` / `record` / `auxiliary`），以及只读 `read`/`glob`/`grep`；编排者没有也不依赖 `send_message`，终态上报写在 final answer 里。`superagent_worker`/`superagent_task_packet` 的参数必须与主控委派的 plan 完全一致，否则被 `ORCHESTRATOR_DEFINITION_FORBIDDEN` 拒绝；`issue` 被 `ORCHESTRATOR_RUN_ACTION_FORBIDDEN` 拒绝；`superagent_review record` 带 `findingTasks` 被 `ORCHESTRATOR_DEFINITION_FORBIDDEN` 拒绝，`close_issues` 被 `ORCHESTRATOR_REVIEW_ACTION_FORBIDDEN` 拒绝；白名单之外的 `superagent_context`、`superagent_workspace`、`superagent_init`、`superagent_recover`、`superagent_context_brief` 与非白名单工具被 `ORCHESTRATOR_TOOL_NOT_ALLOWED` 拒绝（均有可读 reason）。Worker 与辅助审阅者仍拒绝全部 `superagent_*` 插件工具。
- 编排者不是主控绑定：`withOrchestratorWorkspaceBinding` 让 Workspace 操作在 `requireBoundMain` 时用 `OrchestratorScope.workspace`（即 grant 的 `workspace` 根路径）返回绑定结果。`start` 的编排者路径还需通过 grant 根校验：grant 存在且 `orchestrator` 等于调用 Session、`workspace` 仍是已注册的 Superagent Workspace 且 `mainSessionId === authorizedBy`、布局检查 `valid`；失败抛 `workspace-changed`/grant 错误，且在租约、run state、任何派发之前，绝不启动 run。
- 编排者深度：主控（depth 0）→ 编排者（depth 1）→ Worker（depth 2），因此 `subagent.maxDepth` 必须 ≥ 2。`delegate` 在签发 grant 前检查 `ctx.subagents.resolveMaxDepth()`，不足时落 `launch-failed` need-you 行并抛 `subagent-depth-insufficient`（带当前值与至少 2 的可读提示）；`start` 前再以实际 `delegationDepthOf(agent)` 校验一次。不静默失败，也不擅自提高 Host 设置。
- need-you 追加派生「编排者失败」行：`orchestrator-failures.json` 保存每 Workspace feature 最近一条 `{ workspace, feature, kind: launch-failed | run-start-failed | model-error, message, grantId?, orchestrator?, at }`。`task-operations.needYou` 把每条失败经 `orchestratorFailureNeedYouRow` 变成 `id = orchestrator-failure:<feature>` 的合成 `TaskView`（`stage: person`、`waitsFor: blocked`、`execution: failed`、标题含原因与 “Re-authorize or retry”），随现有 `need-you` 工具输出返回，不写票文件。派发失败（含 depth 不足）、`start` 抛错（先于 run 启动）与模型报错（`stopReason` 非 `completed`，含诊断）都会写行；编排者 `completed` 却没有启动 run 也记 `run-start-failed`；编排者未启动 run 就终止时，其 `issued` grant 会被撤销（reason `orchestrator-failed`），以便人类新的显式 `/workspace-run` 能重新授权；成功的 `delegate` 或成功的 `start` 清除旧行。

### 总控会话与跨 Workspace 调度

- **唯一入口**：`portfolio-controller.json` 固定一个 `{ sessionId, name: "portfolio-controller", createdAt, updatedAt, promptedAt?, dshWorkspaceId? }`；`PortfolioControllerStore` 串行读改写 + 临时文件 rename。`PortfolioControllerOperations.ensure` 在该文件为空时用 `ctx.sessionController.create({ sessionId, cwd: 插件 data 目录 })` 创建普通（非 subagent）会话并记下；已有记录直接复用。首次创建后通过 `sessionController.prompt` 注入一次 `Superagent Portfolio Controller` 简报（`promptedAt` 落盘，重复 ensure 不会重发）。总控的 cwd 是插件 data 目录，不是任何 Workspace root；`workspaces.json` 的 `mainSessionId` 从不指向它。`portfolioControllerScopes` 记录唯一的精确 Session id（重启后从 `portfolio-controller.json` 恢复）。
- **DSH 工作区分组**：`ensure` 在创建或复用总控会话后调用 `syncPortfolioControllerDshWorkspace`（包括已有总控会话的分支）。`workspaceController` / `workspaceRegistry` 用 `ctx.get` 可选读取（不加入 `inject`）；任一不可用即跳过，操作抛错只 `logger.warn`，都不影响总控会话本身的创建。controller 记录带 `dshWorkspaceId?`。记录的 DSH 工作区仍在 `workspaceRegistry.list()` 时只补缺失的 `attachSession`，不改名也不重排（用户之后改名 / 拖动顺序都不被改回）。没有记录、或记录的工作区已被用户删除时：用 `workspaceController.create({ path: 总控 cwd 的 realpath })` 创建或复用；只有返回 `created: true` 的新工作区才 `rename` 为固定 `SuperAgent Portfolio Control`（该 cwd 上别人建的工作区返回 `created: false`，保留其已有标题）；随后把总控会话 `attachSession` 进去，并在它还不是第一个时用 `workspaceController.insertBefore(workspaceId, 当前第一个 workspace id)` 置顶；最后把得到的 id 写回 `dshWorkspaceId`。所以重复 ensure 不重建、不重复 attach、不重复置顶，而删除后的下一次 ensure 会重建、升级前已有的总控会话也会补齐。
- **面板入口**：`superagent-workspace` 命令新增只接受无额外字段的 `controller-session` action（Client 侧也是 `controller-session` 写命令记录，自定义命令行显示「已打开总控会话」），返回 `{ sessionId, name, created, prompted, workspaceBound: false, message }`；它不是只读路由 action，仍走会话命令。
- **只读与调度工具**：`superagent_portfolio` 只在总控白名单中，action：`workspaces`（列出 Workspace）、`need_you`（跨 Workspace 聚合 person 阶段票，可带 `workspace` 过滤；按 Workspace 调 `TaskOperations.needYou`，逐 Workspace 失败进入 `warnings`）、`status`（跨 Workspace 读 run 状态，可带 `workspace` / `feature` 过滤；逐 feature 调 `WorkspaceRunOperations.status`）、`authority_status`（读持久 run 权限，见「总控 run 权限」）、`delegate`（见下），以及批次 action `batch_authorize` / `batch_status` / `batch_open` / `batch_revoke` / `batch_advance`（见「批次授权与批次记录」与「编排者上报与自动推进」）。每个跨 Workspace 调用都显式带 `workspace` root；总控调用 `requireBoundMain` 时必须提供 `workspace`，否则抛 `not-main-session`，不回落 cwd。`withPortfolioControllerWorkspaceBinding` 仅对总控 Session id 生效，用 `realpath` 规范化后查插件自己的 `workspaces.json` 记录（未知 root 抛 `workspace-not-found`）。`TaskOperations` 的输入新增可选 `workspace`，派发给 `requireBoundMain`；普通主控若带 `workspace` 必须等于它当前绑定的 root。
- **delegate**：`WorkspaceRunOperations.delegate` 新增可选 `workspace`。总控路径用显式 root（不读 cwd）并跳过 `/workspace-run` invocation 消费；Host 以 `issueRunGrant({ workspace: root, feature, authorizedBy: 总控 Session, orchestrator, now })` 签发 grant（`authorizedBy` = 总控、`workspace` = root、`feature`），再派生绑定它的编排者。`superagent_portfolio delegate` 在调用前只读校验：feature 名合法、`.scratch/<feature>/spec.md` 存在、`readiness.ready` 非空（无 spec 或无 ready 票以 `invalid-request` 拒绝）；缺 `workspace` 或 `feature` 同样拒绝。总控不消耗、也不产生显式的 `/workspace-run` invocation。`delegate` 的开工依据是「生效 run 权限范围 ∪ 已授权批次的 pending item」：pair 在范围内时无需批次（`batchId` 可省），若同一 pair 同时是某批 pending 项仍会把该项记 `started`；不在范围内时仍必须命中一个已授权批次中的 pending item（`batchId` 可选但推荐；见「批次授权与批次记录」）；两者都不命中时以 `batch-item-not-authorized` 拒绝，理由同时说明权限范围 / 撤销状态与批次。
- **编排者启动校验**：`orchestratorGrantRoot` 仍要求 grant 的 `workspace` 是已注册的 Superagent Workspace 且布局 `valid`；`authorizedBy` 除了仍接受该 Workspace 的 `mainSessionId`（原主控路径），也接受 `isPortfolioControllerSession(grant.authorizedBy)`（`portfolio-controller.json` 记录的当前总控；不读 live scope，重启后仍可校验）。其余 grant 类错误（missing/expired/revoked/mismatch）和 `workspace-changed` 路径不变，失败发生在租约/run state/派发之前。
- **白名单与 Worker 策略**：`worker-policy` 对精确的 `portfolioControllerScopes` Session id 应用角色白名单：只允许 `read` / `glob` / `grep` 与 `superagent_portfolio`；其它任何工具（含 `superagent_task`、`superagent_context`、`superagent_context_brief`、`superagent_task_packet`、`superagent_worker`、`superagent_run`、`superagent_review`、`superagent_recover`、`superagent_init`、`superagent_workspace`、`skill`、`bash` 等）被 `tools.guard` 拒为 `PORTFOLIO_CONTROLLER_TOOL_NOT_ALLOWED`，`superagent_portfolio` 的非 `workspaces` / `need_you` / `status` / `authority_status` / `delegate` / `batch_authorize` / `batch_status` / `batch_open` / `batch_revoke` / `batch_advance` action 被拒为 `PORTFOLIO_CONTROLLER_ACTION_FORBIDDEN`。总控不是 subagent，Worker / 辅助审阅者对任何 `superagent_*` 的拒绝分支不变；编排者与普通主控不在总控白名单内。`superagent_portfolio` 也通过 `guardToolFromWorkers` 对 Worker 隐藏并拒绝直接调用。

### 批次授权与批次记录

- **`workspace-batch` 命令**：新的仅人可调用 skill（`WORKSPACE_BATCH_SKILL_NAME = 'workspace-batch'`，`modelInvocable: false`，资源 `assets/skills/workspace-batch.md`）。人在总控会话里调用 `/workspace-batch`（列多个 `<workspace root>:<feature>`，或写 `all ready`），Host 向该会话注入 skill 指令，总控随后调 `superagent_portfolio batch_authorize`。`latestBatchInvocationSeq` 扫该 Session 的 `user/message`（`source.kind === 'skill-invocation'` 且 `name === 'workspace-batch'`，或 user 消息首行以 `/workspace-batch` 开头），与 `batches.json` 的 `sessions[<controller>].consumedInvocationSeq` 比较：没有新调用 → `human-invocation-required`；调用已被消费 → `human-invocation-consumed`。一次 `/workspace-batch` 只授权或撤销一个批次命令；`skill` 工具本身仍对总控拒绝，skill 指令由人通过 DSH slash 调用注入。
- **数据文件**：`batchAuthorizationStatePath()` = `$DSH_HOME/data/dsh-superagent-workbench/batches.json`；`BatchStore` 与 run / grant 状态同款的串行读改写 + 临时文件 rename；`version: 1`，`batches: Record<id, BatchRecord>` 与 `sessions: Record<sessionId, { consumedInvocationSeq }>`。`createBatchRecord` 生成 `id`（randomUUID）、`createdAt`、`updatedAt`、`authorizedBy`（总控 Session）、`invocationSeq`、`allReady`、`items[]`；每个 item 有 `id`、`workspace`（经 `requireBoundMain` 规范化的 root）、`feature`、`status: 'pending'`、`submittedAt`（= createdAt）与 `expiresAt = submittedAt + BATCH_ITEM_TTL_MS`（24h）。
- **授权校验**：`batch_authorize` 的 `items` 逐项走 `requireReadyBatchPair`：显式 `workspace` root（经控制器作用域的 `requireBoundMain` 查插件 Workspace 记录）、`normalizeTaskFeature`、`.scratch/<feature>/spec.md` 存在、`tasks.readiness(...).ready` 非空；任一项不合格以 `invalid-request` 拒绝整批。`allReady: true` 由 `allReadyBatchPairs` 枚举所有已知 Workspace 中满足 spec + ready 的 feature，并过滤已在 pending / started item 的 pair。`items` 与 `allReady` 同时给或都不给、重复 pair、仍被 pending / started 批次项占用的 pair 都以 `invalid-request` 拒绝；`allReady` 解析不到任何新 pair 也拒绝。
- **状态机与过期**：`BatchItemStatus = pending | started | completed | stopped | failed | expired | revoked`。`sweepExpiredBatchItems(state, now)` 只把 `status === 'pending'` 且 `expiresAt <= now`（或 deadline 无法解析）的 item 置 `expired`（`expiredAt`、`finishedAt`、`result: 'expired'`）并更新 batch `updatedAt`；`started` 与终态项永不动。每个读 / 写入口（`batch_authorize` / `batch_status` / `batch_open` / `batch_revoke`）都先扫过期；`batch_status` 是读 action，但会把扫描结果写回。`revokeUnstartedBatchItems` 只把 `pending` 项置 `revoked`（`revokedAt`、`reason`、`result: 'revoked'`）并记 batch `revokedAt`；`started` / 终态项不动。
- **批量开工**：`openBatch` 先 `settleBatchState`（扫过期 + 折入 run 结果），再按 `batchId` 找批次。`items` 省略时选全部 pending 项（plan 为空）；给了 `items` 时每个选择器必须命中该批的 item（否则 `batch-item-not-authorized`，绝不越界），重复选择 `invalid-request`，非 pending 项记入 skipped。对每个选中项依次：再读一次确认仍 pending → `requireReadyBatchPair` 复查 → `WorkspaceRunOperations.delegate({ agent: 总控, workspace, feature, plan })`（`issueControllerGrant` 为该项签发独立 grant：`authorizedBy` = 总控 Session、`workspace` = 该项 root、`feature` = 该项 feature、`orchestrator` = 新编排者）→ 成功后把 item 置 `started` 并写 `grantId` / `orchestrator` / `orchestratorName` / `startedAt`；抛出时把 item 置 `failed`（`reason` = 错误文本、`result = 'failed: <error>'`、`finishedAt`）并继续其他项。结果消息列出 started / failed / skipped。
- **delegate 的批次约束**：`superagent_portfolio delegate` 必须先命中一个已授权批次中的 pending item。它照旧先用 `requireReadyBatchPair` 做只读校验（无 root / 无 spec / 无 ready 票的错误信息与顺序不变）；随后在 `BatchStore.run` 里：带 `batchId` 时批次不存在为 `batch-not-found`、不在该批为 `batch-item-not-authorized`；省略 `batchId` 时在全部批次中按 `(workspace, feature)` 找 pending item，唯一才用，多于一个要求指明 `batchId`，无 pending 但存在其他状态项为 `batch-item-unavailable`，完全没有授权为 `batch-item-not-authorized`。成功后置 `started`；`runs.delegate` 抛错则置 `failed`。`batch_open` 直接调 `WorkspaceRunOperations.delegate` 并同样记录。
- **终态结果**：`reconcileBatchState` 读 `WorkspaceRunStore`：对每个 `started` 且带 `grantId` 的 item，用 `workspaceRunStateKey(workspace, feature)` 取 run record；`record.grantId === item.grantId` 且 `status` 非 `running` 时折入 `completed` / `stopped`（`stopReason`、`result`、`finishedAt = record.stoppedAt ?? record.updatedAt`）。没有匹配 run record 时再看 `readOrchestratorFailures(workspace)` 中同 `grantId` 的失败行 → `failed`（`result: 'failed: <kind>'`、`reason: message`）。`running` 保持 `started`。
- **重启可接**：所有状态都在 `batches.json`（与唯一的 `portfolio-controller.json`），`BatchStore` 不缓存；Host 重启后 `refreshPortfolioControllerScopes` 从 `portfolio-controller.json` 恢复总控身份，`ensure` 复用已存在的总控 Session（`promptedAt` 已落盘，不再注入），`batch_status` 读回持久记录，`batch_open` 只开仍 pending 的项。真实 Host 测试 `portfolio-batch-restart.test.mjs` 重启整个 Host 后用同一 `$DSH_HOME` resume 总控 Session 并继续开工。
- **白名单与 schema**：`PORTFOLIO_CONTROLLER_ACTIONS` 与 `superagent_portfolio` 参数的 `action` enum 新增 `batch_authorize` / `batch_status` / `batch_open` / `batch_revoke`，`PORTFOLIO_CONTROLLER_ACTION_FORBIDDEN` 的提示也列出它们。新增 `batchId` / `allReady` / `items[{workspace, feature, plan?}]` / `reason` 参数与输出 `batch` / `batches` schema；tool description、参数 description 与 `workspace-batch` skill description 都有 zh 翻译。

### 总控 run 权限（portfolio-run-authority）

- **模型与文件**：新增 `portfolio-run-authority.ts`。唯一记录写在 `portfolioRunAuthorityStatePath()` = `$DSH_HOME/data/dsh-superagent-workbench/portfolio-run-authority.json`，`version: 1`，`authority?` 最多一条：`{ id, scope, grantedBy, grantedAt, updatedAt, status, revokedAt?, revokedBy?, revokeReason? }`。`scope` 是 `{ kind: 'all' }`（全部 Workspace 的 feature）或 `{ kind: 'selected', items: [{ workspace, feature }] }`；`status` 是 `active` / `revoked`。记录刻意没有 `expiresAt`：只有人撤销才结束。`PortfolioRunAuthorityStore` 与其它插件状态同款串行读改写 + 临时文件 + rename，读时不缓存；JSON 损坏或形状不支持时抛可读错误，不静默当成没有授权。
- **授予与撤销**：`grantPortfolioRunAuthority(state, { scope, grantedBy, now })` 生成并替换这一条记录（单记录模型，不做多份授权叠加）；`revokePortfolioRunAuthority(state, { revokedBy, reason?, now })` 只把记录置 `revoked` 并写 `revokedAt` / `revokedBy?` / `revokeReason?`，重复撤销幂等并保留第一次的撤销时间。`createPortfolioRunAuthority` / `normalizePortfolioRunAuthorityScope` 拒绝空 `grantedBy`、空 selected 范围与畸形 scope。
- **授予 / 撤销入口（02）**：`portfolio-run-authority-operations.ts` 提供 `PortfolioRunAuthorityOperations`（`status` / `options` / `grant` / `revoke`）与 `registerPortfolioAuthorityCommand`。命令 `/superagent-authority` 是临时名（最终名仍待补），接窄 JSON：`{"action":"status"}`、`{"action":"options"}`、`{"action":"grant","scope":...}`、`{"action":"revoke","reason"?: "..."}`；`scope` 为 `{ kind: 'all' }` 或 `{ kind: 'selected', items: [{ workspace, feature }] }`，由 `normalizePortfolioRunAuthorityScope` 校验；`selected` 的每个 `workspace` root 在 `grant` 时还会用 `realpath` 规范化并核对 `options` 列出的已知 Workspace，未知 root 以 `invalid-request` 拒绝。尾斜杠、符号链接或相对路径都不能再被存成调度器只能当作 `workspace-not-found` 跳过的 root。`grant` 用 `grantPortfolioRunAuthority` 写 01 的那条记录，`grantedBy` 暂记 `'human'`（谁能授予 / 撤销仍待补）；`revoke` 先确认记录存在，再用 `revokePortfolioRunAuthority` 置 `revoked` 并写 `revokedAt` / `revokedBy` / 可选 `revokeReason`，重复撤销幂等。`status` / `options` 只读：`options` 列出已知 Workspace 与 `.scratch/` 下的 feature 目录，供面板勾选。
- **授权即自动调度（03）**：新增 `portfolio-auto-schedule.ts`；`index.ts` 在插件生命周期内启动 `createPortfolioAutoScheduler`，默认每 1 秒 tick，`ctx.effect` 负责 stop。tick 只读 `portfolio-run-authority.json`、`runs.json`、`run-grants.json` 与 `portfolio-controller.json`：没有 active 权限或还没记录总控时不动；总控 live `agent.status !== 'idle'` 时跳过，空闲或冷会话时用 `sessionController.prompt` 投递 `SUPERAGENT_AUTO_SCHEDULE` 唤醒消息（冷会话随之 resume）。`scanPortfolioAutoSchedule` 只枚举授权范围：`selected` 按记录里的 canonical root 精确匹配，`all` 枚举已知 Workspace 中带 `issues/` 的 feature；逐 pair 复用既有 ready 语义（`.scratch/<feature>/spec.md` 存在且 `TaskOperations.readiness.ready` 非空），并跳过 run 记录为 `running` / `waiting-integration`、仍持有未过期 active run grant 或 feature 级租约仍有效的 pair。唤醒消息含机器可读的 `SUPERAGENT_AUTO_SCHEDULE_PAIRS` 行；总控仍用既有 `delegate` 与只读准备的 Task Packet plan 开工，Host 不自行签发 grant 或派生编排者。唤醒签名 = 权限 id/updatedAt + 当前 ready pair 集合。同一签名首次唤醒成功不等于开工：Host 把这次唤醒记为 `wakeAttempts=1` 并暴露 `awaitingStart=true`，30 秒后若该签名仍没有 `delegate`（候选集合没变、没有新 run/grant），就重发同一唤醒，同一签名最多 3 次（含首次）；预算用尽后 tick 返回 `woken-not-started` 且不再重发，直到权限、候选集合变化或 Host 重启。`PortfolioAutoScheduler.snapshot()` 提供可读状态 `{status, awaitingStart, wakeAttempts, maxWakeAttempts, lastWokenAt, nextRetryAt, candidates, message}`，经 `superagent_portfolio` 的 `status` / `authority_status` 输出（`autoSchedule` 字段，并在 pending 时追加到消息文本）和 `/superagent-authority status` 的 `autoSchedule` 暴露；候选集合或权限变化会重置重试预算。投递失败仍按 30 秒退避。撤销会让下一次 tick 直接 inactive，在跑 run 不被打断。重启不新增调度状态文件，直接从权限、run 记录与 grant 重新扫描，因此不会给已 active 的 feature 重复开工；ready 判定复用既有语义，spec 的未决项仍原样保留。 唤醒签名 = 权限 id/updatedAt + 当前 ready pair 与 ready Task id 集合：相同签名只唤醒一次，候选集合或 ready Task 变化才再次唤醒；投递失败按 30 秒退避。 空闲退避：tick 仍每秒比较一次轻量的持久记录指纹（权限 id/status/updatedAt、总控 session、每个 run 的 status、每个 grant 的 status/expiresAt 与租约 id；心跳与 progress 不参与），指纹变化立即重扫；一次扫描落在 `already-prompted` / `no-candidates` / `failed` 后，逐 feature 的 `spec.md` / `issues/` readiness 扫描按 1→2→4→8→16→30 秒指数退避（上限 `PORTFOLIO_AUTO_SCHEDULE_MAX_IDLE_BACKOFF_MS = 30_000`），退避窗口内的 tick 直接复用上次空闲结果，不再逐 feature 读磁盘；退避到期后仍会重扫，所以新 ready 的 feature / Task 仍会被发现。
- **只允许人**：命令经 `ctx.commands.register` 注册，是 DSH 的 human command，不是 Agent tool；`superagent_portfolio` 仍只有 `authority_status`，没有授予 / 扩权 / 撤销 action。每个 `grant` / `revoke` 在写文件前调用 `assertHumanAuthorityCommand`：读 `ctx.sessionQuery.readSession(agent.id)`，要求存在与 `invocation.commandId` 配对的 `command/run` 事件，且 `data.name === 'superagent-authority'`、`data.source.kind === 'user'`；缺失（模型 / Worker / 编排者 / 子代理的内部调用或伪造 id）抛 `human-command-required`，不会写文件。命令 handler 在 `commands.execute` 追加 `command/run` 之后运行，所以正常的人类命令与面板调用都能通过；模型没有能产生该记录的入口。
- **面板**：`src/client/panel.tsx` 新增「总控 run 权限」区：读 `status` / `options`，显示状态、授予者 / 时间和范围（因此命令选的范围会显示出来），可选「全部 feature」或按 `(workspace, feature)` checkbox 勾选后 `grant`，在 active 时 `revoke`。`authorityRun` 由 `src/client/index.tsx` 接到 `runPortfolioAuthorityCommand`（`/superagent-authority`）；所有文案在 `src/client/messages.ts` 的 zh / en，`superagent-authority` 命令记录由 `command-view.tsx` 的 `AuthorityCommandRow` 本地化展示。范围 UI 仍是 spec 未决项，本实现用 per-feature checkbox 作为临时方案。
- **覆盖判定**：`runAuthorityCovers(record, workspace, feature)` 只认 `active`；`all` 覆盖任意 Workspace 的 feature，`selected` 按记录里的 canonical Workspace root 精确匹配。`resolvePortfolioRunAuthorization({ authority, workspace, feature, batchAuthorized })` 返回 `{ allowed, basis: 'authority' | 'batch' | 'authority+batch' }` 或 `{ allowed: false, reason }`；拒绝理由同时写权限范围 / 撤销状态与「没有已授权批次点名该 pair」。
- **delegate 的并集**：`superagent_portfolio delegate` 仍先 `requireReadyBatchPair`（无 root / 无 spec / 无 ready 票的行为不变），然后读 run 权限：范围覆盖时走 `claimOptionalBatchItem`——不要求批次，若同一 pair 恰有 pending 批次项则顺手认领并在成功后置 `started`；范围不覆盖时走 `claimRequiredBatchItem`，与原有批次约束一致（`batch-not-found` / `batch-item-not-authorized` / `batch-item-unavailable` / 多批 pending 需 `batchId`）。两者都不命中时抛 `batch-item-not-authorized`，message 用 `resolvePortfolioRunAuthorization` 的可读 reason。`batch_open` 不变：它本来就是批次半边的开工路径，批次项按批次授权开工。
- **撤销只挡新开工**：撤销只改权限记录，不触碰任何 run grant、run state、feature 租约或集成队列。已开始 run 持有的是开工时签发的普通 grant；Host 不会因权限撤销而 revoke 它，run 照常跑到终态（终态时仍按既有规则作废该 run 的 grant）。
- **主控权限不变**：`workspace-run-operations.ts` 的非总控 `delegate`、`/workspace-run` / `/workspace-implement-spec` 的 `latestInvocationSeq` + `consumedInvocationSeq` 校验、主控自己的 `issueGrantInternal` 都没有改动，也不读 run 权限文件。run 权限只影响总控 Session 的 `delegate`。
- **只读 action 与重启**：`superagent_portfolio` 新增 `authority_status`，返回 `{ authority?, openDecisions, message }`；它不写记录、不签发 grant。授予 / 撤销只走 `/superagent-authority` 命令（以及面板通过同一命令的调用）。`PORTFOLIO_CONTROLLER_ACTIONS` 与 tool schema 同步加入该 action 和 `authority` 输出；tool / action 描述的 zh 翻译补进 `host-description-zh.ts`。Host 重启后 `authority_status` 与 `delegate` 直接读文件，不需要缓存迁移；真实 Host 测试 `portfolio-run-authority.test.mjs` 覆盖同 `$DSH_HOME` 重启后的读回与继续开工。
- **未决项**：`PORTFOLIO_RUN_AUTHORITY_OPEN_DECISIONS` 明确列出 spec 未决的 5 项——human-only 命令名、范围表示与选择 UI、谁能授予 / 撤销、扫描范围时复用的 ready 判定、与批次同时命中时的优先级 / 去重细节；`authority_status` 原样返回，文档与测试都不假装已定。本实现把 `/superagent-authority`、per-feature checkbox 和 `grantedBy: 'human'` 当作临时实现选择，没有在 spec 里定案。当前并集靠「同一 feature 只允许一张 active run grant」避免重复开工，这是既有 grant 唯一性，不是新决定的优先级规则。

### 编排者上报与自动推进

- **上报走返回值**：`ORCHESTRATOR_TOOL_ALLOWLIST` 不再包含 `send_message`；`orchestratorPrompt` 要求编排者在 final answer 里写 `SUPERAGENT_REPORT completed`（全部 Task done + 集成 + 整体 review verdict `pass`）、`SUPERAGENT_REPORT need-human`（有票 / 决定等人）或 `SUPERAGENT_REPORT failed`（run stopped / failed），随后写一行原因。`parseOrchestratorReport()` 从最终 assistant 文本里解析该行（容忍粗体 / 反引号 / 前导行），`renderOrchestratorReport()` 用 grant 的 workspace / feature / grantId 补齐权威事实，`createOrchestratorReportMessage()` 生成带插件 source `superagent-orchestrator-report` 的普通 Host user message。`createWorkspaceRunOperations` 注册的 `ctx.on('subagent/end')` 监听所有编排者 activation（含 Host 唤醒后的 cold resume），用 `ReportOrchestrator` 的 scope 找 `authorizedBy` 并把消息 `followup` 给该 Session；批次发起时收件人就是总控，主控直接 delegate 时就是该主控，prompt 不写死收件人。Host 解析到合法 report 同时把 `reportState` / `reportedAt` 写进对应 batch item。`ORCHESTRATOR_REPORT_STATES` / `orchestratorReportLine()` / `ORCHESTRATOR_REPORT_SOURCE_KIND` 是这组标记与 source 的单一来源。
- **上报缺失兜底**：`subagent/end` 没有合法 report 行时，若本次 activation 是模型错误（stopReason 非 `completed`）仍记原有 `model-error` 行（消息附实际结尾文本）；若 run 已到终态（`completed` / `stopped` / `needs-decision`）且 run 确实启动过，则记 `report-missing` 行，`orchestratorFailureNeedYouRow()` 为它派生 `orchestrator-report-missing:<feature>`（`stage=person`、`waitsFor=blocked`），消息保留编排者实际结尾文本。run 仍在 running / waiting-integration / waiting-review 时的中途 final reply 不算缺失，Host 仍可唤醒同一编排者。全票 done 的 feature 不会隐藏 / 清除该行（与普通 `orchestrator-failure` 不同），下一次成功 start / completion 才清除。
- **三态与其它 feature**：每个 feature 的 run 有各自的编排者与 feature 级租约；一个 feature 的 `need-human` 上报不会 stop / revoke 其它 item，总控按 `need_you` 跨 Workspace 读回该票（只读派生）并把 Workspace / feature / 票号 / `waitsFor` 转述给人；其它 item 继续在原 run 里运行到终态。
- **`batch_advance`**：`superagent_portfolio` 新 action，`batchId` 必填。`PortfolioControllerOperations.advanceBatch` 在 `settleBatchState`（扫过期 + 折入 run 终态 + `endFinishedBatches`）之后，在 `BatchStore.run` 里用 `FinalReviewStore` 读插件自己的 review 状态：对每个 `status === 'completed'` 且尚无 `reviewPassedAt` 的 item，若最新 review 的 `verdict === 'pass'` 且 `reviewedTaskIds` 与当前 `tasks.list` 的 task id 集合完全一致（review 不 stale），写 `item.reviewPassedAt` 并把它放进 `newlyPassed`（已经 pass 的放进 `passed`）；同一 item 只写一次。随后 `next` = 该 batch 顺序里第一个 `pending` item，`ended` = `batch.endedAt` 已写（`endFinishedBatches` 只在没有 pending / started item 时写一次 `endedAt`）。
- **自动推进**：`batch_advance` 只登记与返回，不自己派发（plan 由总控按 feature 的 Task 准备）：总控在工作结果里报告人验收通过，并用现有 `batch_open`（带下一项的 `{workspace, feature, plan}`）开工 `next`。没有 `next` 时 `ended: true`，总控报告批次结束。返回值是 `{ batch, newlyPassed, passed, next?, ended, warnings, message }`；tool schema 加 `newlyPassed` / `passed` / `next` / `ended` 以及 batch item 的 `reviewPassedAt?` 与 batch 的 `endedAt?`。
- **幂等**：`reviewPassedAt` / `endedAt` 都只写一次；重复上报再调 `batch_advance` 的 `newlyPassed` 为空、`next` / `ended` 不变。重复推进走 `batch_open` 的既有 pending 检查：只开工仍 `pending` 的 item，已 started / terminal 的跳过；批次结束后 `batch_open` 返回 `no pending item to open`，不会重复 delegate / grant。
- **提示词与测试**：`portfolioControllerPrompt` 说明 Host 解析编排者 final answer 并把 report 作为 Host message 投递过来，总控仍识别首行 `SUPERAGENT_REPORT <state>`：`completed` 时 `batch_advance` → 报告人 → `batch_open` 下一项；`need-human` 时 `need_you` 转述并保持其它 item；`failed` 时报告失败原因；并强调重复上报 / 推进幂等。真实 Host 测试 `test/host/portfolio-report-advance.test.mjs` 覆盖：批次发起 → Host 解析 completed report 并投递给总控、`reportState` 写入 batch item、验收通过后 `batch_advance` → `batch_open` 下一项 → 批次 `endedAt`（含重复 advance 幂等）；主控直接 delegate → Host 把 report 投递给该主控（另一种收件人）；只 final reply、不带 report 行的编排者 → `orchestrator-report-missing:<feature>` need_you 行带实际结尾文本；以及 `need-human` / `failed` report 的分发与其它 feature 继续运行、跨 Workspace `need_you` 聚合。解析三态 / malformed / 尾随细节的单元测试在 `test/orchestrator.test.ts`。

### 恢复

`superagent_recover` 处理 Host 重启或插件重载：

- 扫描本 Workspace/feature 的 `running` 任务及其 Worker Session 引用；缺失的进程状态绝不当作成功。
- 先解析 feature，再取得（或回收）该 feature 的 recovery 租约（旧 `{root}` 记录兼容读取）；`leases` 中 holder 已不活跃（例如重启后的编排者会话）或心跳超时的陈旧租约被回收，原因进入 `warnings`；同 feature 租约仍有效时以 `workspace-busy` 拒绝（同一 Workspace 的其它 feature 不受影响）。
- 读取 Worker Session 的最终结构化 Report：有效则按 Report 规则追加并映射执行状态（`done` → `review`）；无效或缺失则记为 `failed`。
- 幂等：重复进入不会重复追加 Report、清理、合并或启动 Worker；已 `done` 的任务跳过。
- 只结算：不重建编排者会话（不调用 `subagents.startActivation`）、不重新派工、不签发新 grant；run record 的 `owner` 保留原值，状态置为 `stopped`（`stopReason: host-restart-recovery`），并释放回收到的租约。
- 不改变 triage `Status`、不回滚已集成的 merge、不删除未提交内容；保留工作树/分支，并把需要人跟进的条件写进结果与 Context record。

### 整体 review 与收尾

`superagent_review` 只在所有 Task 都 `done` 且已集成后允许记录，且每个完成的 Task 集只做一次：

- 该 feature 的 run 编排者或主控自己做 review，或调用 `auxiliary` 通过官方 subagent runtime 派只读辅助审阅者（无 Task 票、不是 Worker，只允许只读工具与 `structured_output`）。编排者可调用 `status` / `record`（可写 findings 文本）/ `auxiliary`，但 `record` 带 `findingTasks` 被拒、`close_issues` 被拒。主控不再被要求做这个 feature 的整体 review，但仍保留定义与 Context 权威。
- 评审按工作区约定落盘：PR 前 `.scratch/<feature>/reviews/<agent>.md`，有 PR 时 `docs/pr/<n>/review-<agent>.md`，并在最后完成的 Task 的 `## Executions` 中追加 `review:` 引用。
- findings 必须转成新 Task（主控可用 `findingTasks` 建票；编排者不能用 `findingTasks`，应把 findings 文本报告给主控或人）或留给人工，绝不能带着 findings 报 pass。review verdict 是 findings 时，正在 `waiting-review` 的 run 被标 `needs-decision` 并进入 `need_you`（`run-needs-decision:<feature>`），**不自动建票**。
- Host 硬检查：委派 run 的全部 Task `done` 且集成后，没有当前 pass review 就不算完成，run 停 `waiting-review` 并由 Host 给编排者发消息催它现在做；编排者执行 `status` + `record` / `auxiliary` 后 run 才被结算。因票失败 / 阻塞中途停下时不做 review，直接 `stopped` 并把失败票的现场留在 `need_you`。
- 收尾摘要包含已完成 Task、未决问题、仍未修复的 bug 票、可关闭的外部 issue、保留的工作树/分支和人工下一步；不自动改实现、创建 PR、push 或合并主干。
- `close_issues` 仅主控可在人显式授权后调用（编排者被 `ORCHESTRATOR_REVIEW_ACTION_FORBIDDEN` 拒绝）：人可勾选收尾列出的具体 issue，或明确同意整批 `closeAllCloseable`；未授权时只返回可关闭列表且不动外部状态。关闭结果/失败原因回写票内，已关闭的 issue 不重复调用。

## 工具与 skill

| 名称 | 作用 |
| --- | --- |
| `superagent_workspace` | 列出、检查、创建、导入、进入、释放 Workspace |
| `superagent_init` | 初始化状态查询、范围选择后的执行（`execute`）、范围 3 侦察（`recon`） |
| `superagent_context` | 主会话向 `docs/notes/context.md` 追加记录并标记取代（Worker 禁用） |
| `superagent_context_brief` | 只读，按需获取同一规则生成的 context brief（Worker 禁用） |
| `superagent_task` | 读取 Task、就绪 frontier、待你处理（`need_you`，只读返回全部 person 阶段票）、列相近 bug 票并建本地 bug 票、改执行状态、追加 Report（可带结构化 `needs`）、预览/导入外部 issue（`import_issue_preview` / `import_issue_apply`）、推送 bug 票到外部 issue（`push_issue`）、集成（`integrate`） |
| `superagent_task_packet` | 校验并生成五块 Task Packet（不启动 Worker） |
| `superagent_worker` | 按 Task Packet 启动临时 Worker，接收并回写 Report |
| `superagent_run` | 启动、委派（`delegate`）、签发 grant（`issue`）、停止（`stop`，柔和/硬）或查询一次确定性的 `/workspace-run` 循环 |
| `superagent_portfolio` | 仅常驻总控会话可用的跨 Workspace 调度：`workspaces`、`need_you`、`status`、`authority_status`（读持久 run 权限）、`delegate`（带显式 `workspace` root 与 `(workspace, feature)`；依据为 run 权限 ∪ 批次授权），以及批次 `batch_authorize` / `batch_status` / `batch_open` / `batch_revoke` / `batch_advance` |
| `superagent_recover` | Host 重启/插件重载后的中断任务恢复 |
| `superagent_review` | 整体 review 的状态查询、记录、只读辅助审阅，以及人显式授权后关闭外部 issue（`close_issues`） |
| `workspace-init` skill | 初始化流程；人和模型都可调用 |
| `workspace-grill-with-docs` skill | spec 前的可选需求 Grill；仅人可调用 |
| `workspace-run` skill | 编排循环；仅人可调用 |
| `workspace-implement-spec` skill | `workspace-run` 的薄别名，共用同一 `superagent_run` 循环与授权；仅人可调用 |
| `workspace-to-spec` skill | 从现有对话/文档/grill 结论整理一个 feature 的 spec；仅人可调用 |
| `workspace-to-tickets` skill | 先给方案再写本地 `.scratch` Task 票；仅人可调用 |
| `workspace-report-bug` skill | 把人类报告的 bug 写成带 `Kind: bug` / `Regression of` 的本地 fix Task 票；人显式要求时用 `import_issue_preview` / `import_issue_apply` 只读预览并在人确认后导入外部 issue 或记录 wontfix，或用 `push_issue` 推送并回写 `External`；仅人可调用 |
| `workspace-batch` skill | 总控会话里的人工批次命令：授权一批 `(workspace, feature)`（或 `all ready`）、开工、查看、推进、撤销；Host 写 `batches.json`；仅人可调用 |

所有工具带 `superagent_` 前缀，主会话可用；唯一的总控会话只拿到 `superagent_portfolio` 与只读工具（`read`/`glob`/`grep`），不绑定 Workspace；绑定 grant 的编排者子 Agent 会话只拿到白名单工具（`superagent_run`/`superagent_task`/`superagent_task_packet`/`superagent_worker`/`superagent_review` 与只读），可做调度动作和该 feature 整体 review 的 `status` / `record`（不含 `findingTasks`）/ `auxiliary`，其余定义权动作被显式拒绝；它没有发消息工具，终态上报写在 final answer。Worker 被显式拒绝或从工具列表中移除。

## 数据与状态

- 插件自有状态在 `$DSH_HOME/data/dsh-superagent-workbench/`（Workspace 绑定与初始化状态、run 状态 `runs.json`、run grant `run-grants.json`、编排者失败行 `orchestrator-failures.json`、review 状态、串行集成队列 `integration-queue.json`、总控身份 `portfolio-controller.json`、批次授权 `batches.json`、总控 run 权限 `portfolio-run-authority.json`），用串行化 + 临时文件 rename 原子写入。
- Workspace 内的文档、票、`docs/notes/context.md` 是共同事实；插件状态与文件冲突时报告，以文件为准。
- 不读取、不迁移旧插件状态；两个插件可以同时安装，互不协调所有权。

## 权限与安全边界

- 主会话绑定是所有权变更：进入已绑定 Workspace 需要人类在面板显式接管，Agent 工具只能返回 `user-action-required`。
- Worker 继承主控的 DSH 权限/审批策略，不能提权；插件不宣称在 `danger-full-access` 下存在 OS 级隔离。
- Worker 工具/skill 由 Task Packet 限制；`structured_output` 必须保留；Worker 不能写票或 Context。
- 编排者权限是角色白名单（run/task/task_packet/worker/review + 只读；不含发消息工具）：可用 `superagent_review` 的 `status` / `record`（不含 `findingTasks`）/ `auxiliary` 做该 feature 的整体 review；不能建票、改验收、写 Context 权威、关闭外部 issue 或改权限边界；越权调用有稳定错误码；编排者的 Workspace 校验走 grant 的根路径而不是它自己的绑定。
- 总控权限是更窄的角色白名单（`superagent_portfolio` + 只读）：可跨 Workspace 读 `need_you` / run 状态，读持久 run 权限（`authority_status`），并以显式 `workspace` root 为 `(workspace, feature)` delegate。开工依据是**持久 run 权限范围 ∪ 已授权批次仍 `pending` 的条目**：范围内无需批次，范围外仍须批次，两者都不命中以 `batch-item-not-authorized` 拒绝；run 权限不过期、可撤销，撤销只挡新开工、在跑的 run 继续。它不能授予 / 扩大 / 撤销 run 权限，不能建票、改验收/权限边界、写 Context 权威，越权调用返回 `PORTFOLIO_CONTROLLER_TOOL_NOT_ALLOWED` / `PORTFOLIO_CONTROLLER_ACTION_FORBIDDEN`；它不绑定任何 Workspace，显式 root 查插件自己的 Workspace 记录，不读 cwd。
- 集成前按实际变更路径校验 Task Packet 分配范围；范围外提交不得集成。
- 所有代码外部动作（PR、git push、主干合并、发布）都不由插件执行；唯一的外部 issue 写入是上文人显式触发的 bug 票推送；导入只 GET 读取外部 issue，绝不改标签/评论/指派/状态。

## Host 配置要求

`/workspace-run` 的编排者位于 delegation depth 1 并要派 Worker（depth 2），所以 Host profile 必须设置 `subagent.maxDepth` 至少为 2（DSH 默认 1）。在 profile 的 `cordis.patch.yml` 中：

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

未配置的槽位不运行；显式配置但 `command` 为空或 `timeoutMs` 非正数会在验证时报可读错误。`verify` 不从 Task Packet 的自由文本 `testEnvironment` 推断。

## 已知限制

- 重派与集成都经集成队列异步进行：没有 in-flight Worker 时 run 挂起为 `waiting-integration`，由 Host 唤醒编排者 Session 继续；主控直连 `start` 的路径在挂起处等待结果（不唤醒另一个会话）。并发上限、重复与重试次数仍被约束。
- DSH subagent 容量在启动时采样一次，之后由 Host 准入控制。
- Task Packet 在 run 与 Worker 派发两处各校验一次。
- 只读辅助 review 审阅者没有 shell/git，不能运行 `git diff`；需要看 diff 时由主控或编排者自己 review。
- 预 PR 的 review 文件不自动迁移到 PR 目录，由人在建 PR 后迁移。
- 活动租约的持有者活跃判定用本 Host 的 `ctx.agents` 注册表；跨进程同时运行两个 Host 不在本插件的并发模型内（持久租约与心跳会记录 stale 原因，但不提供跨进程的分布式锁）。
- 集成只做本地 merge；PR、git 推送与主干合并始终由人决定。
- 需求 Grill 在全局 `grilling` / `domain-modeling` 任一不可用时，缺失部分使用插件内嵌的精简 fallback；fallback 与全局 skill 的同步更新留待后续。
- 需求 Grill 的提问卡片依赖当前 Session 中可用的 DSH `ask_user_question` 工具；不可用时会回退到原有文字提问协议，不另建问题 UI。
- 可衡量的 token 有效比指标尚未实现，当前只靠设计约束（文档只读一次、输入只带必要信息、不保存问答等）。
- 工具/skill 描述的语言在插件加载时确定，切换 DSH 语言后需重启 DSH；Host 描述只认 DSH 已保存的 `locale.preference`，未保存时回退英文；skill 正文、工具结果/错误与非面板 Host 错误仍为英文。
- 只读远程通道依赖 profile 提供 `webServer` 且已注册该路由；Client 只在 HTTP(S) origin 或 DSH Desktop 应用 origin `dsh-app://app` 上使用该路由（Desktop 经 `dsh-app` 协议桥）。`webServer` 不可用、旧 Host 未提供路由、传输失败或页面 origin 不受支持（如 `file:`、`data:`）时，Client 回退到 `superagent-workspace` 会话命令，此时只读 `overview` / `init-status` / `need-you` 仍会出现在会话时间线。写操作与 `init-claim`/`init-select` 无论是否启用远程通道都仍会留下命令记录。全局 Workspace 列表仍对所有 Session 可见，未按当前 Session 作用域过滤。
