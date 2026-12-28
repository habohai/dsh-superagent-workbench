# dsh-superagent-workbench

[English](README.en.md) | 中文

`dsh-feature-workbench` 的完整继任者，按 DeepSeek Harness 官方插件契约从零开发。

**Workspace** 是需求的资源事实层；**领域主责**是绑定 Workspace 的领域主责；**Worker** 是一次临时 subagent 执行。旧插件 `dsh-feature-workbench` 保持稳定、只修 bug，本插件不在运行时依赖它。

## 核心概念

- **Workspace**：需求目录，保存仓库 Worktree、文档、票和上下文记录。
- **领域主责**：绑定 Workspace 的领域主责，负责初始化、任务拆分、验收标准与 Context 权威，并可读状态、报 bug、评审；它不产生 run 授权、不派 Worker、不做集成。run 授权只来自总控，执行归编排者。
- **总控**：不绑定 Workspace、长期常驻的唯一会话，只做跨 Workspace 调度（读 need_you / run 状态，按人授权的持久 run 权限范围或批次为 `(workspace, feature)` 派编排者，两者取并集；run 权限生效时在范围内自动调度「需要一次 run」的 feature（ready / 待集成 / 待重验））；不建票、不改验收、不写 Context 权威。
- **Worker**：临时 subagent，只拿 Task Packet 和分配的上下文，返回结构化 Report。
- **收尾**：所有 Task 完成后只做一次整体 code review（由该 feature 的编排者或领域主责做）。Host 对它做硬检查：没有当前 `pass` 的整体 review 时 run 不算完成，Host 主动催编排者做；review 判 `findings` 时 run 进 `needs-decision` 并出现在 `need_you`；因票失败 / 阻塞中途停下时不做 review。最终 PR 和合并由人决定。

## 设计原则

追求用更少的 token 完成更多、更精准的任务（token 有效比）；superagent 工作台是实现手段，不是目标。上下文、brief、Task Packet、Worker 输入只带必要信息，新功能的设计和验收都要过这一条。

## 功能

### Workspace 入口与面板

- 识别并校验现有 Workbench 布局，只读导入，或创建最小布局并注册为 DSH 项目。
- Workspace 标题在插件内唯一：创建、首次导入或发现（enter）一个新 Workspace 时，若 title 与已有 Workspace 相同就拒绝并给出可读错误、要求改名（`workspace-title-duplicate`）；改名后可再创建，不同名不受影响。已有数据不回溯校验：历史重复标题仍可列出、进入、导入已有 root 与释放，只在本次会新增记录时检查。
- 领域主责绑定与显式接管：一个 Workspace 只有一个领域主责，一个领域主责 Session **只服务一个 Workspace**（1:1，换绑要先解绑，旧的降为普通会话），Worker 永不成为领域主责。
- 独立右侧栏页签：总控的 Workspace 入口按形态判别（新建 / 复用 / 迁移 / 拒绝），迁移可预览并按行落地（「确认迁移」带 approvalToken），显示初始化状态并提供重新初始化入口。
- **迁移的分支只有一个来源**（workspace-lifecycle/07）：预览里每行显示的分支 = `git clone --branch` 实际用的分支 = 写进 `WORKSPACE.md` 的分支；旧元数据里的 `integrationBranch` 若与工作树分支不同，预览必须显式标出将以哪个分支检出。克隆后断言 `HEAD` 与请求分支一致，不一致报 `repository-add-branch-mismatch` 并整体回滚；写表前再逐行校验一次，不一致拒绝写表。

- 「接入仓库」批量表单：绑定 Workspace 的卡片里有「接入仓库」入口，可加多行（类型 `dev` / `contract` / `reference`、URL 或本地路径、分支、slot），一次提交走 `superagent-workspace` 的 `add-repositories` action；Host 把每个来源 `git clone` 到 Workspace 根目录下的 `<slot>` 并追加 `WORKSPACE.md` 仓库表，`真实仓库` 记来源。slot 省略时取仓库名、与表或本批重名依次追加 `-2` / `-3`；分支省略时用来源默认分支。任一行失败整体回滚：`WORKSPACE.md` 不写，本次已克隆的目录全部删除；全部成功才原子写表。凭据沿用本机 git（SSH key / 已配置的 https），插件不保存 token。`superagent_workspace` 工具同一 action 接受同样的 `repositories` 数组。
- 页签顶部的「总控会话」入口：调用 `superagent-workspace` 的 `controller-session` action，确保并打开插件数据里固定的唯一总控会话（不用人新建）。
- 「总控 run 权限」区：显示持久 run 权限的状态、授予者 / 时间与范围（human-only 命令选的范围也显示在这里），可选「全部 feature」或按 `(workspace, feature)` 勾选后授予，并在生效时撤销；授予后总控在范围内自动调度 ready feature，撤销则停止新开工；文案走 `src/client/messages.ts` 的 zh/en 字典。
- 「待你处理」区块按会话角色分级：**总控**读跨 Workspace 聚合的 `need-you`，**按 Workspace 分组**（组标题显示 ws 标题与该组行数），每组给一个「打开领域主责」入口；该 ws 没有领域主责（`planningSessionId` 为空）时组标题标「暂无领域主责」并引导到上方 Workspace 入口（不自动创建）。**领域主责**只读本 Workspace 的 person 阶段行，**按 feature 分组**，组内每行给票号 + 一句文字指引（`needs-decision` 在对话里回答、`blocked`/`failed` 说清处置方式、派生行说明「重跑或下一次 run 会清除」），**不渲染指向自己的跳转按钮**。排序：组间按名称，组内派生行在前、票行按票号；只显示非空组，全空时留一行空态。编排者 / Worker / 其它角色不读、不显示。行内**没有**批准 / 驳回 / 重跑这类写动作按钮；Host 会在行上带可选的 `rowKind`（`derived` / `ticket`）与 `hint`，Client 优先用它们、旧 Host 缺字段时按 id 前缀兜底。文案走 `src/client/messages.ts` 的 zh/en 字典。
- **面板按会话角色分五套视图**：总控 / 领域主责 / 编排者 / Worker / 其它，每套只渲染该角色能用的区块（编排者与 Worker 不读 need_you、不给写入口）。
- **总控的 Workspace 区是单入口**：一个 Workspace 路径输入 + 可选标题，由 Host 判别形态后只呈现该形态需要的输入——`empty`「将新建」、`v2`「将复用」（已有领域主责时给「复用 / 新开一个」二选一）、`v1`「需迁移」（补目标路径，默认 `<旧目录>-v2`，可预览按行识别结果）、其它形态只显示拒绝理由。领域主责与普通会话看不到这一区。
- **「需求归档」独立成区**：领域主责的归档控件不再挂在「运行需求」区，而是独立的 `data-feature-archive-section`，只对 `stage=done` 的 feature 提供归档 / 恢复；总控与领域主责都能看到自己的只读摘要。
- **「需求可调度性」区（workspace-lifecycle/08）**：领域主责（只看自己的 Workspace）与总控（看全部 Workspace）都会看到每个 feature 的唯一可调度性判定——可调度，或不可调度并点名原因（缺 `spec.md` / 没有票 / 票不合规（缺 `Docs domain` 或 `Execution` 非法）/ 没有可开工的票 / 已有 run 在跑 / 已归档）与下一步（`/workspace-to-spec`、`/workspace-to-tickets`、补票字段、定稿或解除阻塞）。判定与文案来自 `src/feature-schedulability.ts` 这一处（`classifyFeatureSchedulability` + zh/en 文案表），面板与总控的 `status` / 唤醒消息 / 拒绝消息读同一次判定、同一套文案；`.scratch/` 为空或没有任何 `spec.md` 时明确说「缺的是 spec，不是票」。该判定只解释、不改变准入（仍是「有 spec + 有可开工的票」才派 run）。
- 「运行此需求」区块：仅在当前 Session 是该 Workspace 的绑定领域主责时显示，列出本 Workspace 的 `.scratch/` 需求（feature 名 + 可运行状态；可运行 = 有 spec 且**需要一次 run**（`featureNeedsRun`：有 ready 票、或有已 `review` 待集成的票、或有集成后验证失败待重验的 `blocked` 票），复用面板已加载的 run 权限范围选项里的 feature-state 投影，不新增读取命令）。每行有「运行此需求」按钮：点击经 Host 的 `superagent-workspace` `run-requirement` action，把一个首行为 `/workspace-dispatch {workspaceTitle}.{feature}` 的人类消息排入总控会话并附带精确的 `{workspace, workspaceTitle, feature}`；领域主责自身不产生 run grant，由总控消费该 invocation 后经批次 `batch_authorize` / `batch_open` 派编排者。成功显示「已交给总控」，失败显示可读原因（`requirement-not-found` / `requirement-not-runnable` / `requirement-handoff-failed`）；没有需求或没有可运行需求时按钮禁用并说明原因。按钮表达「现在就要跑这个」（直接点名一条需求，不必等常驻 run 权限的自动扫描），与 `portfolio-run-authority` 的常驻自动调度并存，不改变它只扫 ready 的语义；文案走 `src/client/messages.ts` 的 zh/en 字典。
- DSH 会话面板「环境」分栏的仓库行：本插件注册 `conversation.session.panel.environment.row`，按 `WORKSPACE.md` 仓库表渲染三组行——开发仓库（各自当前分支与干净/脏）、契约仓库（表里记录的契约 tag 及其 commit）、参考仓库（只列名字）；仓库表 v2 用 `<!-- workbench-repo-table: v2 -->` 版本标记并新增 `类型` / `契约 tag` 两列，类型列缺失或空单元格按 `dev`，非法类型值明确报错，旧四列无标记表仍按全 `dev` 兼容读（无需迁移）；扩展表缺少标记或标记不符时照常读但写入会警告并停止，不静默丢列；没有仓库表 / Workspace 不存在时返回空、不渲染行。数据来自只读 `repositories` action（与其它只读读取同一个 `GET /superagent-workbench/api/read` 路由），只读 `WORKSPACE.md` 与本地 Git 状态；不 fetch、不比较契约 tag 是否落后主干、不走 `superagent-workspace` 命令协议，也不修改或隐藏 forge 的检出 / 本地变更 / 连接行。文案走 `src/client/messages.ts` 的 zh/en 字典。
- 面板的「仓库工作树」管理区与 `superagent_repository` 工具：开发仓、契约仓、参考仓都能用同一套护栏移除——仍有 running / review 的 Task 引用它（task worktree 或持久 run plan 里还有该 Task 的分配），或需求 worktree 有未提交改动（含未跟踪文件），就拒绝并说明原因、保留 worktree 与表行；否则删除 worktree 并只移除 `WORKSPACE.md` 里该槽位的表行，不误删其它仓库或其它表行。面板入口在右侧栏页签（「管理仓库」→ 每行「移除」→ 二次确认，经 `superagent-workspace` 的 `remove-repository` action，打开时才读只读 `repositories` action 且不回退到会话命令）；Agent 用 `superagent_repository`（`action: "remove"`、`repo: <槽位>`）。详见 `docs/detail/repos.md` 的「移除仓库」。
- 契约 tag 校验 + need_you：`WORKSPACE.md` 仓库表里每个 `contract` 行各自记自己的 `契约 tag`（一个需求可登记多个契约仓，Task Packet 的 `repos` 可引用其中若干；被引用的契约仓资源带已校验的 `contractTag`，Task Packet markdown 写 `Contract tag: <tag>`，`contracts.md` 列出）；`superagent_contract_tag` 的 `list` 只读列出契约仓已记录的 tag、该 tag 是否存在及其已有本地 tag 列表（`git tag --list`，不 fetch），`set` 把人工填写或从列表选出的 tag 写进该行 `契约 tag` 单元格，写前校验它在契约仓本地存在（缺失则拒绝且不改表；守卫拒绝被外部改过的表；`set` 不创建 / 移动 / 删除 tag）。`tag` 在人工审核并合并契约 PR 后，按 06 的主干判定（remote HEAD 记录 + `main` / `master` 保留字）校验该行 `分支` 的合并结果已进入主干（默认先 `git fetch` 刷新 remote-tracking ref，`refresh: false` 可跳过；`branch-is-trunk` / `merge-not-verified` / `trunk-ambiguous` 均拒绝且不建 tag），在该主干提交上创建人给名（或从已有 tag 选名）的 annotated tag，并把 tag 写进该行 `契约 tag` 单元格——只新增 tag 引用，不合并主干、不 push 分支、不改主干提交内容；已有同名 tag 指向别的提交时以 `tag-already-exists` 拒绝、绝不移动。`superagent_task_packet` 校验与 `superagent_run start` 预检（在取租约、标记 grant 开始与写 run record 之前）都校验本次引用的契约 tag 存在；缺失或不存在时以 `contract-tag-missing` 拒绝，不启动 run、不派发 Worker、不写无效的 Task Packet 引用，并在 need_you 里派生 `contract-tag-missing:<feature>` 行（`waitsFor: blocked`、`execution: failed`），逐条写明哪个契约仓缺哪个 tag；补齐或换成存在的 tag 后同一张 grant 可直接再 `start`（无需重新授权），成功 start 清除该行。`dev` / `reference` 行不校验；只读本地 tag，不比较是否落后主干。
- 会话面板「运行」活动分栏（`superagent.run`，order 190，排在 DSH 自带「子智能体」200 之前）：本插件经 `ctx.sessionPanelActivities.register` 上报，一条 run 一行（feature、编排者、DSH 七态与相对时间）；展开是该 run 的票（票号、过长省略的标题、状态图标、28px 行高，不显示 Worker 名），按 run 聚合，项数不随 Worker 数增长。只列本会话在当前绑定 Workspace 的 run，不跨 Workspace 聚合。状态取共享 feature-state 投影的 `stage` / `flags` / `counts`（与 `superagent_status`、`action=state` 同一个读取，也用于选项列表），不自己数票、不另算状态：执行/派发 → `running`，等集成 → `waiting`，blocked / awaiting-human / needs-decision → `attention`，全部完成 → `done`，run 失败停住 → `failed`，人停（`soft-stop` / `hard-stop`）→ `canceled`，其余空闲 → `inactive`。`waiting-integration` 时行上显示 `progress.pending` 对上的集成队列请求 kind、task 与自其 `startedAt` 起的「已运行 Ns」（每秒更新），`waiting-review` 显示等整体验收；等待中的 run 不显示为已完成。数据来自只读 `activity` action；`observe` 只在分栏被订阅时读取，取消订阅即停止（不写任何状态）。停止复用 `superagent-run` 的 stop 语义（默认柔和停，硬停可选，二次确认）。文案走 `src/client/messages.ts` 的 zh/en 字典。
- 面板、页签、初始化范围名称/描述、客户端错误和面板 Host 操作错误跟随 DSH 全局语言（Settings → General → Language；当前 zh/en）。
- 在 Web 与 DSH Desktop 上，面板自动打开检查与挂载的只读 `overview` / `init-status` / `need-you` 走 Host 只读 HTTP 路由（`GET /superagent-workbench/api/read`，依赖 profile 的 `webServer`），不再把只读读取写进会话时间线；Web 页面通过同源 HTTP(S) fetch 访问该路由，DSH Desktop 页面（`dsh-app://app`）通过同源 fetch 经 Desktop 的 `dsh-app` 协议桥转发到已认证的 Host。`webServer`、路由或传输不可用，或页面 origin 不是 HTTP(S) / `dsh-app://app`（如 `file:`、`data:`）时，只读读取回退到同一会话命令。共享 overview store 与一次 attach 合并读取保持不变。写操作（创建/导入/进入/接管/释放）与 `init-claim` / `init-select` 仍走 `superagent-workspace` 会话命令并保留命令记录；全局 Workspace 列表的可见范围未改变。
- 会话时间线中仍保留的 `superagent-workspace` 写操作与 `init-claim` / `init-select` 命令记录使用插件自定义行：标题为本地化的「Superagent 工作台」，并按 action（进入/接管/创建/导入/释放/初始化选择/领取/状态/概览/待你处理/列表/检查/批量接入仓库/运行此需求等）显示可读摘要；运行中、失败、请求或返回无法解析时都有可读回退。每行都有可用键盘操作的展开/收起控件，展开后显示该操作的说明以及格式化后的请求 JSON 与返回 JSON。`superagent-authority` 的授予 / 撤销命令记录也使用插件本地化命令行（`AuthorityCommandRow`）；其他命令继续使用 DSH 通用命令卡片。命令协议、记录内容和只读路由均未改变。
- 工具/参数 description、skill description 和命令 description 在插件加载时按 DSH 已保存的 `locale.preference` 选择 zh/en；切换语言后重启 DSH 生效。skill 正文、工具结果/错误与非面板 Host 错误仍为英文。

### 初始化（`workspace-init` skill）

固定四类范围，无默认值；新 Workspace 最多自动提示一次，导入/发现的既有 Workspace 不自动提示。面板固定表单、`superagent_init` 工具和 `/workspace-init` 共用同一 Host 操作。

| 范围 | 内容 |
| --- | --- |
| 1 | 固定五个人答槽位 + 启动命令探测，补齐 `AGENTS.md` 基本信息 |
| 2 | 在范围 1 基础上，仅缺失时起草 `docs/prd.md` / `docs/design.md`，未知项标待补 |
| 3 | 只读侦察，写带日期的现状笔记，不改 PRD/design |
| 4 | 不初始化，只记录选择状态 |

- 只填空槽或仍含待补标记的槽位；已有值不覆盖，删除标记视为人接管。
- 范围 2 的需求来源来自表单/状态，空值标为待补，不让模型生成。
- 范围 1/2/3 完成后都经共享写入器追加一条初始化 Context record。

### 需求 Grill（`workspace-grill-with-docs` skill）

可选、仅人触发：写 spec 前由人显式输入 `/workspace-grill-with-docs` 启动，不做强制闸门，不拦截 `/workspace-dispatch`。

- 运行在绑定 Workspace 的领域主责；一次只处理一个 feature（唯一自动定位、多个让人选、没有就问），未绑定则停止并提示从面板进入。
- 先读工作区文档（`AGENTS.md`、`WORKSPACE.md`、`GLOSSARY.md`、`docs/prd.md`、`docs/design.md`、`docs/notes/context.md`、`docs/adr/*`）；文档只读一次，提问引用章节而不复述原文。
- 复用全局 `grilling` 与 `domain-modeling`；任一不可用时，缺失部分用插件内嵌的精简 fallback；subagent 只并发查互不依赖的问题且其回答不算人的确认。
- 所有对人问题（feature 选择、feature 命名与每道 grill 问题）都以 DSH 原生 `ask_user_question` 卡片呈现：一次调用只带一个问题，带清晰 header；推荐答案放第一项并标 `(Recommended)`/`（推荐）`，有意义的备选附 tradeoff 说明；卡片返回的 `selected`/自定义回答才是人的回答，跳过或 pending 不算确认。全局 `grilling` 的纯文字 Q1/Q2 格式与此冲突时以卡片规则为准；`ask_user_question` 不可用时回退原有文字提问协议。
- 未决题生命周期：跳过（`selected` 为空且无 `custom`）或 timed pending 当下，就把问题与未决原因写进 `spec.md` 的 `## 未决问题`（只写问题和原因，不写问答）、不立刻重问，继续其余互不依赖的 frontier；收尾前对仍未决的题再问一次，仍无答案则保留；下次显式 `/workspace-grill-with-docs` 先复问未决题，回答后记录决定并移除该项。未决题不写 `human-confirmed` Context record，还有未决题时不宣称达成共识。默认 blocking 模式不返回 pending；timed preset 的 pending 不是答案，原卡仍可回答，到收尾仍未回答按未决处理。
- 每轮确认的决定立刻追加到 `spec.md` 的「决策 / 非目标」，冲突随轮次追加到「对既有文档的影响」（写清冲突对象、判断与修改建议，不自动修改 PRD/design）；结束时写影响执行的 `human-confirmed` Context records 并提示下一步。
- 不保存问答过程，不建 `grill.md`；与初始化范围 2 相互独立，不改初始化、`/workspace-dispatch` 或旧插件。

### 本地工作流 skills（`workspace-to-spec` / `workspace-to-tickets`）

三个命令由插件自带、仅人类可调用（`modelInvocable: false`），覆盖 spec → tickets → 派活的完整闭环；不需要安装外部 Matt Pocock skills，也不注册它的短名。全局 `grilling` / `domain-modeling` 仍可选复用。

- `workspace-to-spec`：读取当前对话、工作区文档、已有 grill 结论和既有 spec/tickets，把缺失的 spec 章节补齐（Problem Statement / Solution / User Stories / Implementation Decisions / Testing Decisions / Out of Scope / Further Notes）；不重新访谈、不追加需求问题。保留已有「决策 / 非目标」「对既有文档的影响」「未决问题」，不覆盖已确认决定；无法从现有材料得出的写 `待补`/未决，不编造，不自动修改 PRD/design，不写问答过程或 `grill.md`；结束时给出 spec 路径和下一步 `workspace-to-tickets`。
- `workspace-to-tickets`：读 spec 与已有 tickets（spec 缺失时停止并提示先 `workspace-to-spec`）；先展示拆票方案（标题、Blocked by、交付范围/粒度，垂直切片，按依赖上游编号），经人明确确认后才写本地 `.scratch/<feature>/issues/NN-*.md`（写完先留 `draft`，等用户说可以再定稿）（Task 票格式：What to build / Blocked by / Status / 可勾选验收）；票面验收只要求与本次改动相关的测试 + build/typecheck，旧模板的 `pnpm check` 全量验收须改写成两层形式（全量属于集成后 Host 闸门）。该命令本身只看本地文件：不调用 Gitee API、不创建 Gitee 工作项/PR、不接外部 tracker，不建 Task worktree、不派 Worker、不启动 run。新票缺 `**Execution:**` 时按 `draft`（草稿）——写完后领域主责须用 `superagent_task` 的 `set_execution` 把每张票从 `draft` → `pending` 定稿，才进入就绪前沿、才会被调度。
- `/workspace-dispatch`：唯一的人类调度入口，在总控会话里显式调用（`/workspace-implement-spec`、`/workspace-run`、`/workspace-batch` 已删除，旧名不再注册）。不带参数时总控先用只读的 `dispatch_options` 列出已知 Workspace 与需求，再用一张 `ask_user_question` 多选卡（`multi_select: true`）让人选：选 1 个 = 单条批次，选多个 = 批量批次；带参数时解析 `{workspace}.{feature}` 短标识（用 Workspace title，不用目录路径），短标识命中多个同名 Workspace 时不失败，展开带完整路径的候选、人选择后才执行。单条与批量都写同一份批次记录（24 小时过期、可撤销）。run 授权只来自总控（run 权限或已授权批次，经 `superagent_portfolio` 的 `delegate` / `batch_open` 开工）；领域主责调用 `superagent_run` 会被拒为 `controller-authorization-required`。
- 未决问题：spec 的 `## 未决问题` 非空时，`workspace-to-tickets` 先列出未决项及其影响范围，由人明确确认后才继续（可拒绝或先回去 `workspace-grill-with-docs`），不是硬闸门，也不宣称达成共识。

### Bug 反馈（`workspace-report-bug` skill）

已完成 Task 之后发现 bug 时，由人显式输入 `/workspace-report-bug` 建一张本地 fix Task 票；模型和 Worker 都不能自建。新票进入 `.scratch/<feature>/issues/`，并让该 feature 的整体 review 按现有机制重新打开。默认只建本地票；只有人再明确要求推送时，才会把一个 bug 票推到外部 issue。

- 票头带 `**Kind:** bug` 与 `**Regression of:** <feature>/<NN>`。原 Task 必须存在且 `execution` 为 `done`，否则拒绝并说明原因；追溯不到时可显式写「无」，但必须同时记录发现来源（谁、何时、何处）。
- 票内写清现象、复现步骤、期望与实际、原 Task；新票固定为 `Status: ready-for-agent`、`Blocked by` 为空；但缺 `**Execution:**` 时按 `draft`（草稿）——不再直接进入可派发前沿，须由领域主责用 `superagent_task` 的 `set_execution` 把它从 `draft` → `pending` 定稿；**定稿前必须先问人**（等用户明确说可以才定稿，用户沉默、`/workspace-dispatch` 勾选、拆票方案确认都不算同意）。
- 建票前先列相近票：同 feature 且 `Regression of` 指向同一原 Task 的票优先，其次按标题与现象文本相似度；只提示由人决定新建或追加，不阻断建票。
- 内置插件自己的精简诊断协议（复现 → 定位层级 → 根因假设 → 最小验证 → 定修复范围），建票与后续 fix Task 共用；不依赖也不引用外部诊断 skill，诊断不是硬闸门。
- fix Task 的 Task Packet 自动带同一份诊断协议与回归验证要求；其 done Report 必须含 `reproduction:`（复现证据）和 `post-fix:`（修复后结果）两条 verification，否则不能进入 `done`：集成会拒绝并说明缺哪一条，同时保留 task worktree、task branch 与票面现场。普通 Task 的 Packet 与完成路径不变。
- 单一事实源仍是这张本地 Task 票：不额外写 `docs/bugs/`。建票绝不自动推送；人显式触发 `superagent_task` 的 `push_issue` 时，Host 才从目标仓库 git remote 识别 Gitee（优先）/GitHub/GitLab 与 `owner/repo`（SSH 与 HTTPS 形态），创建或更新 issue，并把 `**External:** <platform>:<owner>/<repo>#<number> <url>` 回写票头。同一 `platform + owner/repo + number` 重复推送只更新已记录的 issue，不产生重复；不同仓库可有多条 `External`。
- 推送凭据按 DSH 凭据存储/环境层（如 `GITEE_TOKEN`、`GITHUB_TOKEN`、`GH_TOKEN`、`GITLAB_TOKEN`、`GLAB_TOKEN`）解析，最后回退到本机已登录的 `gitee` / `gh` / `glab` CLI；token 不写入仓库、票或日志。缺少凭据或 issue 写权限时明确报出缺哪一项，不报假成功。推送只写票头 `External` 字段与 issue 标题/正文，不关闭或改外部 issue 状态，也不调用 Gitee/GitHub/GitLab 工作项。
- 导入（外部 → 本地）：人给出 Gitee（优先）/GitHub/GitLab 的 issue URL 或 `<owner>/<repo>#<number>`，先调用 `superagent_task` 的 `import_issue_preview` 只读拉取标题、正文与作者（默认只取首帖，显式 `includeComments: true` 才取评论），复用与推送相同的凭据解析与 HTTP 传输，并返回内容绑定的 `approvalToken`；已导入的 issue 只报告、不重复拉取或建票，且不写任何文件。领域主责读相关代码后必须给出 `yes` / `no` / `needs-more-info` 预判、理由和具体代码/文档位置，不能只复述 issue。
- 导入写入门槛：只有人显式确认后，才用 `import_issue_apply` 的 `confirmed: true` 与 preview 的 `approvalToken` 写入：`yes` 建带 `**Kind:** bug` 与 `**External:**` 的本地票；`no` 在 `.scratch/<feature>/wontfix/` 记录带理由与代码位置的 wontfix 决定；`needs-more-info` 不写。同一 `platform + owner/repo + number` 不重复建票或记录；导入只读外部 issue，不改标签、评论、指派或状态，也不调用工作项。
- 原 `done` Task 状态不变，最终由人确认修好并关闭 bug。`superagent_review` 的收尾摘要整体列出该 feature 仍未修复的 bug 票（票号 + 标题 + `Regression of` 原 Task，不逐个提醒），并列出挂在本地已修复（`done`）bug 票上、尚未关闭的外部 issue 并标注可关闭；不做 bug 数量统计，也不新增「阻塞发布」标记。
- 关闭外部 issue 只走 `superagent_review` 的 `close_issues`，且必须由人显式授权：只关闭人勾选的 issue，或人明确同意关闭的整批「可关闭」issue；授权前不改动任何外部状态。`close_issues` 只接受已修复 bug 票上的 issue，关闭成功或失败原因回写到票内 `## Executions`（成功 `external-close:`、失败 `external-close-failed:` 引用），已记录关闭的 issue 不会再次调用；推送与导入仍然从不关闭外部 issue。

### 上下文

- `docs/notes/context.md` 是耐久账本：稳定 id、日期、来源、性质、状态、影响范围、决定/问题、取代关系、链接。
- 权威规则：已确认只能来自人确认；agent 推断只能是待确认或已取代；人确认记录不能被 agent 推断记录取代。
- 绑定领域主责在进入/激活 Workspace 时收到一次 ≤500 token 的 context brief（仓库/分支、关键文档与索引指针、最近最多 5 条记录）；同一 Session+Workspace 只注入一次，重启不重复；Worker 永不接收。
- `superagent_context_brief` 可按需读取同一份规则生成的 brief。

### Task 与 Worker

- 复用 `.scratch/<feature>/issues` 的票；triage `Status` 保持不变，新增 `Execution` / `Worker` / `Reports` 和 `## Executions` 区，以及人显式推送或导入时写入的 `External`。
- 执行状态：`draft / pending / running / review / done / blocked / needs-decision / failed`；新票缺 `**Execution:**` 时按 `draft`（草稿，不算就绪、不会被自动调度；领域主责 `set_execution` 走 `draft → pending` 定稿，且定稿前要先跟用户确认，不是一建票就自动定稿）；`review` 与 `done` 分开。
- 按 `Blocked by` 与执行状态计算就绪 frontier；未解析的阻塞项使任务不适格并报告。
- Task worktree：`<workspace>/.scratch/<feature>/worktrees/<NN>-<slug>/<repo>`，分支 `task/<feature>/<NN>-<slug>`，从需求 HEAD 建立；已分配分支可 fetch / push、可创建 PR，但不 rebase 到需求分支（集成仍是非快进 merge，见「主干边界」）。
- Task Packet 五块校验：任务契约、逐 repo 资源、仅人确认的事实、权限与工具、交付契约；缺资源拒绝，不自动扩范围。
- Worker 通过官方 subagent `spawn` 非继承启动，cwd 为任务根目录；工具/skill 由 Task Packet 限制，插件编排工具对 Worker 禁用；Worker 的 Report 是最终 assistant 消息中的一个 JSON 对象。
- Report 校验：`done` 必须有验证证据，非 `done` 必须说明原因/已完成部分；写 Task 的 `done` Report 还必须在可选 `commits` 字段列出至少一个 commit SHA；`done` 回写为 `review`。
- 验证分两层：Worker 只跑与本次改动相关的测试加 build/typecheck（不跑无关的全量套件），并在 Report 的 `verification` 写明实际执行的命令与结果；Host 不解析、也不重跑 Worker 的命令。集成成功后由 Host 在需求 worktree 上跑插件 Config 配置的全量验证（见「集成与清理」）。票面或 plan 里旧模板的「pnpm check 通过」属于 Host 闸门的要求，不是 Worker 要执行的全量命令；`testEnvironment` 只描述相关测试的环境/命令。
- Report 可带可选结构化 `needs`：`answer`（等人回答）/ `review`（历史取值，保留兼容）/ `blocked`（等人处置）。Host 按 `reportStatus`（`done` → `review`、`needs-decision` → `answer`、`blocked`/`failed` → `blocked`）与票执行状态校验，冲突的组合被拒绝并说明原因；`needs: review` 与 `done` Report 都不再让票进入 `need_you`；老票没有 `needs` 时按执行状态推导，不回填。
- `blocked` 票的人工出口：人手工解冲突/合并并验证后，领域主责用 `superagent_task` 的 `resolve` action 记录 `disposition`（`done` / `needs-decision`）、处置说明与证据（merge commit / 验证输出）；它追加一条 `Worker: none` 的 Execution 记录并直接把票推到目标状态，`done` 记录带 `Reference: integration:<task>` 供 `isIntegrated` 读取，不再需要伪造 Worker 或走 `running -> review -> done`。`set_execution` 仍拒绝 `blocked -> done` 并提示改用 `resolve`；`done` 票永不重开，bug 票仍须先有带回归证据的 done Worker Report。
- **冲突类 `blocked` 有显式重新集成出口**（agent-robustness/24）：集成因 merge 冲突失败时，票的 blocked 成因被记为 `integration-conflict`（与 `verification-failed` 区分），`need_you` 行带 `blockedCause` 且提示「先解冲突」。冲突解完后领域主责用 `superagent_task` 的 `requeue_integration` 声明「已解冲突」——Host 写一条 `Worker: none` 的 requeue 执行记录（不是伪造 running），票回到待集成并进入 `featureNeedsRun`；**未声明之前冲突类 blocked 不算需要 run**，避免每次 run 都撞同一个冲突。
- **验证期间换 HEAD 不判失败**（agent-robustness/25）：集成后验证开始时记录需求工作树 HEAD，结束时若被别的 feature 推进，结果记为 `superseded` 并自动重排一次，而不是 `failed`；信息里写明 `HEAD` 从哪个提交移动到哪个，人能一眼看出是竞态而非代码问题。
- **评审 pass 会回收 run 记录**（agent-robustness/26）：记录整体评审 `pass` 时，若 run 仍停在 `verification-failed` / review-findings 的 `needs-decision` / `dispatch-failed`，Host 把它收敛为终态并清掉对应的派生 `need_you` 行，收敛过程留痕（原因与时间）；closeout 不再把这些已被 pass 覆盖的历史失败列为 Unresolved，而评审记 `findings` 时不得收敛。
- `need-you` 是纯派生查询（不建表）：`src/task-stage.ts` 从执行状态、最新 Worker Report 状态与 `needs` 按固定顺序推导 `person / working / idle / ended`；`draft`（草稿）最先派生为 `idle`（先于 Report 驱动的规则）；`pending`（等依赖）、`running` 与 `review`（等 Host 自动集成的中间态）永远不是 `person`，`done` 是 `ended`。`need_you` 只列 `blocked` / `failed` / `needs-decision` 与编排者失败：`review` 的票派生为 `working`，`done` Report 或 `needs: review` 不再让票成为「等人验收」行。run 因其他原因停下时，仍处 `review` 的票转 `blocked` 后进入 `need_you`，由人决定继续还是结束。`superagent_task` 的 `need_you` action 只读返回当前 Workspace 所有 `person` 票（id、标题、feature、在等什么），不修改状态。

### 集成与清理

- **Workspace 分成两条串行车道**（portfolio-control/10）：**集成车道**（建 task worktree → 集成 merge）与**验证车道**（集成后验证，含验证重跑与 closeout）各自每 Workspace 一条串行队列。这样某张票在验证（可能几分钟）时，下一张票仍能建 worktree 并派 Worker——之前两者挤在一条队列里，稳态并发被压到 1。同一 Workspace 的验证仍然串行，不放宽验证闸门的判定。
- **集成队列的存储与消费者**：上述两类请求都写进每 Workspace 一份的持久队列（`$DSH_HOME/data/dsh-superagent-workbench/integration-queue.json`）；Host 后台消费者每 Workspace 一个、一次只消化一个请求，不创建也不占用模型 Session。请求记录 `id`、`workspace`、`feature`、`task`、`submitter`、`status`（`queued` / `running` / `done` / `blocked` / `failed`）、`attempts`、`result`，写入沿用串行读改写 + 临时文件 + rename。它是队列而不是锁：同一 `(kind, feature, task, repos, closeout)` 的重复提交加入现有请求（已完成的 `integrate` 结果直接复用，不会二次 merge）；一个请求失败/冲突记录可读原因并继续处理后面的请求；重启时把上次遗留的 `running` 请求重新排队。
- **提交后不等、阻塞等待与唤醒**：run loop 把 worktree / merge / verify 请求入队后立即继续派发其它就绪 Task；没有 in-flight Worker 且只剩队列请求时，它在**同一次 `superagent_run start` 调用里阻塞等待**（run 记录 `status: waiting-integration`，持久化在 `runs.json`），队列请求终态后继续——turn 不结束，DSH「子智能体」栏显示 running。abort 返回可恢复的 `waiting-integration`（不记 run-failed）；stop 经 stopInterrupt 打断等待；Host 重启时扫 waiting-integration 的 run 补发唤醒；对阻塞中的编排者不发过期 wake；不设等待上限。grant 仍为 `started`、不当作终态。领域主责不再有直连 `start` 路径；所有 start 都来自绑定 grant 的编排者。
- 只集成执行状态为 `review` 且最新 Report 为 `done` 的 Task。
- 合并前预检：需求 Worktree 干净、任务分支/worktree 存在、所有变更路径在分配范围内。
- 合并前硬闸门（只读 Task 全部跳过）：
  - 每个仓库执行 `git rev-list --count <baseline>..<taskBranch>`，结果为 0 时拒绝并返回稳定标识 `no-new-commits`，消息写明仓库、分支和 baseline；
  - 任务 worktree 的 `git status --porcelain --untracked-files=normal` 必须为空，否则拒绝并返回稳定标识 `dirty-task-worktree`，列出前若干个脏路径，且不产生合并提交；
  - 写 Task 的 `done` Report 必须带至少一个 `commits` SHA，且每个 SHA 都存在于某个任务分支历史并落在其 `baseline..taskBranch` 区间内；缺失或不可验证时该 Report 视为无效 done（按 failed 处理），不进入合并。
- 采用非 fast-forward 本地 merge；冲突中止并保留现场，任务转 `blocked`；多仓库部分失败不回滚已集成仓库。
- 合并后兜底：需求分支必须相对 baseline 真的发生变化，完全没有变化时返回 `verification-failed`，不写 done。
- 集成后验证闸门（`verify` Config）：默认 `verify.timing: each`，每张票集成成功后立即在该仓库的需求 worktree 运行它自己的 `verify.repos[slot].command`（有自己的 `timeoutMs`）。通过 → 继续；失败 / 超时 / 命令不存在 / 配置无效（空命令）/ 运行后 worktree 不干净或 HEAD 被改动 → 失败归因到该仓库，票转 `blocked`、run 停止，已合并提交与现场保留，**不自动回滚**。
- 验证结果（命令、耗时、通过/失败与摘要）追加到票的 `## Executions`（`reference: verification:<task>`），失败原因写明是哪个仓库、哪条命令。
- `verify.timing: closeout` 时不逐票跑，而是在全部集成完成后、整体 review 之前按仓库各跑一次；失败归因到该仓库最后集成的票并使其 `blocked`。
- `verify` 没给某仓库配置（或整个 `verify.repos` 为空）时该仓库不跑验证、行为与以前一致；票面写 `**Verify:** skip — <理由>` 才跳过该票的集成后验证（缺理由不跳过，仍照跑）。只读 Task 不合并需求 worktree，不跑集成后验证。
- 验证失败 blocked 后，下一张由总控签发的 run grant（新授权）只重跑验证、不重派 Worker；通过则票 `done` 并清理任务 worktree/分支。验证运行不得改动 git 现场，脏了报告失败、不算通过。
- 集成成功后清理干净的任务工作树/分支；脏现场或 `blocked`/`needs-decision`/`failed` 一律保留。
- 合并前闸门失败保留任务 worktree、任务分支和现场，票停在 `review`。
- 主干边界：`superagent_git` 可 push 已分配分支（仓库表记录的需求分支，或本 Workspace 内 worktree 检出的任务分支）、创建 PR（目标可为任意分支，包括 `main` / `master`）、把中间分支合进自己的 feat 分支（仓库表记录的分支）。任何会让主干前进的动作——merge / rebase / cherry-pick 到主干，或直接 push 到主干——都以 `trunk-advance-forbidden` 拒绝并给出清晰错误；主干按仓库 remote HEAD 记录判定，`main` / `master` 永远是主干；在主干上打 tag 不算推进内容。主干合并与最终 PR 审核始终由人决定。

### `/workspace-dispatch` 与 run 编排

- `/workspace-dispatch` 是仅人类可调用的唯一调度入口（`modelInvocable: false`，在总控会话里显式调用；旧的 `/workspace-implement-spec`、`/workspace-run`、`/workspace-batch` 已删除）。它只授权 `(workspace, feature)` 批次条目，run 授权只来自总控：总控凭 run 权限或已授权批次，经 `superagent_portfolio` 的 `delegate` / `batch_open` 开工；领域主责调用 `superagent_run` 会被拒为 `controller-authorization-required`。一次只处理一个 feature。
- Host 确定性循环：按票号找就绪 frontier，默认并发 3，受 `worker.maxConcurrent` 与 DSH subagent 容量约束；本 Host 内跨所有 run 的活跃 Worker 总数还受 `worker.globalMaxConcurrent`（默认 6）约束，超过全局上限的派发排队（不报错），run 记录 `waitReason` 并在结果 `warnings` 给出可读等待原因；每个 Task 同时最多一个 Worker。
- 非 `done` Report 后最多自动重派一次，且只做**预授权有界修复**（补已确认 Context fact 引用或重新确保既有 Task worktree），不能扩大 scope/验收/权限/仓库/写边界；无可用修复即停止。
- 停止条件保留现场：`blocked`/`needs-decision`/`failed`、无就绪但仍有未完成、需要新授权；集成后验证失败以 `stopReason: verification-failed` 停止（票 blocked，合并结果保留）。
- 人可随时停：`superagent_run` action `stop`（`mode: "soft" | "hard"`，省略即默认柔和）或面板的停止区（两种模式显式可选，默认柔和）。循环在每轮和每次等待前检查停止信号，停止派发并在结束时释放租约。柔和停不再派发新 Task、在跑 Worker 做完；硬停通过祖先权限取消在跑 Worker 的 activation，在跑票落 `blocked`、worktree / 任务分支提交 / 现场保留、不写 `failed`。只有 run 拥有者或其创建祖先链上的会话可以 stop，越权返回 `stop-not-authorized`；stop 不自动续跑。run 因其他原因停下时，仍处 `review` 的票会转 `blocked` 并进入 `need_you`。
- 每个 Task 结果追加 agent 推断、待确认的 Context record。
- run 与 recovery 共享 feature 级活动租约（key = Workspace 根路径 + feature），租约持久记录在 run state 的 `leases` 里：有效 = 持有者 Session 仍活跃 **且** 心跳未超时；同一 Workspace 的不同 feature 可并行，同一 feature 的 live run 期间拒绝恢复和重叠 start。旧版本写入的 `{root}` Workspace 级租约记录仍兼容读取：有效时阻挡该 Workspace 的每个 feature，陈旧时被回收并写明原因。持有者已不在（例如重启后）或心跳超过 `run.heartbeatTimeoutMs` 的旧租约可被回收，并在结果 `warnings` 中给出原因（旧 holder / 旧心跳时间 / 超时值）。
- 给人看的时间按 DSH 显示时区格式化：`superagent_run` 状态消息里的 `heartbeatAt`、`startedAt`、`updatedAt`、`stoppedAt` 走同一个格式化器，输出带数值偏移与 IANA 时区名的 `2026-12-17 20:40:38 +08:00 (Asia/Shanghai)`。显示时区优先本轮用户消息上的 `source.clientTimeZone`（唯一且有效时），缺失、多个或无效时用 `@deepseek-ai/dsh-time-context` 配置的 `timeZone`，再缺失用进程时区，不写死偏移。`runs.json` 与工具结果里的原始时间字段仍是 ISO UTC。

### 编排者会话与 run grant

- 领域主责不产生 run 授权，也不执行 run 循环。唯一能授权 run 的是总控 Session：它通过自己的 `superagent_portfolio` 的 `delegate` / `batch_open` 路径签发一张持久 run grant（`workspace / feature / authorizedBy / orchestrator / issuedAt / expiresAt / status`；未启动 24 小时过期，run 进终态即作废），派生一个绑定该 grant 的编排者子 Agent 会话，并立即返回编排者会话 id、名称与 grant id。领域主责调用 `superagent_run`（issue / delegate / 非编排者 start）会被拒为 `controller-authorization-required`，错误信息指向总控；调用 `superagent_worker` 被拒为 `PLANNING_WORKER_FORBIDDEN`。领域主责仍保留建票、改验收标准、写 Context 权威、读状态、报 bug 与评审。
- 编排者是官方 `spawn` subagent 的子 Agent 会话（`origin: subagent`，delegation depth 1），一个 feature 一个固定编排者、跨 run 复用（第一次定稿时就 spawn 并命名该固定编排者 Session；grant 仍一 run 一张、都指向同一个编排者）。命名规则 `orchestrator-<feature-slug>-<sessionId 前 8 位>`（由固定编排者的 Session id 派生并 pin 住，之后每次 run 不变）（小写字母/数字/连字符、≤32 字符、不以 `lead` 命名）；它的 `startActivation` label 是 `编排者 · <feature>`（英文 Host 为 `Orchestrator · <feature>`，复用 `hostLanguage` 判断）。Worker 的 label 是 `Worker · <taskId>`，spawn `name` 为 `worker-<taskId 的 slug>-<workerId 前 8 位>`（≤32 字符；workerId 后缀让重派同一票时不与已记入 catalog 的旧 name 冲突）。DSH 自带「子智能体」分栏不改：扁平 label 已能区分角色，`path` 与悬停「来自：…」按 name 显示 `<orchestrator name>/<worker name>` 层级。preset 继承总控当前 preset（不另传 `agentPreset`），模型路由继承总控当前模型（不传 `agentOptions`）。`superagent_run action start` 由编排者出示绑定它的 grantId 运行同一个 Host 循环；总控的 `delegate` 调用已经返回，不需要等 run 结束。
- 总控在 `delegate` 时把 Task Packet 计划交给 Host 并固定：编排者可省略 `plan`（Host 使用委派计划），但传入不同的 goal/acceptance/nonGoals/permissions/repos/facts/readOnly 会被 `invalid-plan` 或 `ORCHESTRATOR_DEFINITION_FORBIDDEN` 拒绝。run state 的 `owner` 记录编排者会话，`planningSessionId` 记录签发该 grant 的 Session（总控委派的 run 即总控）。run 循环另写 `heartbeatAt` / `heartbeatCount`，并在每次心跳时一并刷新 Workspace 租约的 holder / kind / 心跳。
- 编排者权限取白名单：`superagent_run`（只允许 `start` / `status` / `stop`）、`superagent_task`（只允许 `list` / `need_you` / `readiness` / `set_execution` / `append_report` / `create_worktree` / `cleanup_worktree` / `integrate`）、`superagent_task_packet`、`superagent_worker`、`superagent_review`（只允许 `status` / `record` / `auxiliary`；`record` 可写 findings 文本但不能带 `findingTasks`），以及只读工具 `read` / `glob` / `grep`。编排者没有 `send_message` 之类的发消息工具，也不需要它：终态上报写在 final answer 里。它不能 `issue` grant，不能建票 / 导入 / 推送，不能调用 `superagent_context`、`superagent_workspace`、`superagent_init`、`superagent_recover`、`superagent_context_brief`；`superagent_review` 的 `findingTasks` 被 `ORCHESTRATOR_DEFINITION_FORBIDDEN` 拒绝，`close_issues` 被 `ORCHESTRATOR_REVIEW_ACTION_FORBIDDEN` 拒绝。其余越权调用返回稳定错误 `ORCHESTRATOR_TOOL_NOT_ALLOWED` / `ORCHESTRATOR_RUN_ACTION_FORBIDDEN` / `ORCHESTRATOR_DEFINITION_FORBIDDEN` 和清晰原因。Worker 的拒绝策略不变：Worker 仍不能调用任何插件工具。编排者身份以持久 grant 的 `orchestrator` 字段为判据，不只依赖内存 `orchestratorScopes`：Host 重启或冷恢复后，插件从 `run-grants.json` 重建该 Session 的 `OrchestratorScope`，白名单约束仍然生效。
- 编排者不被当作领域主责绑定：它的 Workspace 校验使用 grant 携带的 `workspace` 根路径（确认仍是已注册的 Superagent Workspace、且绑定仍属于 `authorizedBy`），而不是要求编排者自己被绑定。校验失败抛出 `workspace-changed`（或 grant 类错误），并且发生在获取租约、写 run state、启动 Worker 之前，绝不启动 run。
- **整体验收是 Host 硬检查，不是 prompt 期望**：委派的 run 在全部 Task `done` 且集成后，Host 读插件自己的 review 状态。没有当前（`reviewedTaskIds` 与 Task 集合一致）`pass` review 时不把 run 标 `completed`，而是持久化为 `waiting-review`：grant 保持有效，Host 在**同一次 `superagent_run start` 的同一个 turn** 里把「现在做整体验收」的提示 steer 给仍在运行的编排者（下一个 step 就能看到，执行 `superagent_review` 的 `status` → `record` / `auxiliary`）；记录 `pass` 后 Host 才把 run 标 `completed` 并作废 grant。`SUPERAGENT_REVIEW_REQUIRED` 只在编排者结束 turn 后 run 仍停在 `waiting-review` 时作为 post-turn fallback 补发一次。`findings` 则把 run 标 `needs-decision`（`stopReason: review-findings`），进 `need_you` 的派生行 `run-needs-decision:<feature>`（`waitsFor: answer`），不自动建 Task 票。run 因票失败 / 阻塞中途停下时不进入该检查、不提示 review，直接 `stopped`，失败票本身出现在 `need_you`。所有 run 都由总控委派、由编排者拥有，因此都走这条硬检查。
- 创建 task worktree 前的干净度检查失败时，run 以 `dispatch-failed` 停止：`stopMessage` 与派生的 need_you 行 `run-dispatch-failed:<feature>`（`waitsFor: blocked`、`execution: failed`）写出 `git status --porcelain` 的具体路径（每仓库至多前 5 个，其余计数），区分未提交修改与未跟踪文件，并提示常见原因是领域主责直接改仓库文件；不 stash、不提交、不 reset。
- 编排者自身失败进入 `need_you`：无法派发（含 depth 不足、启动失败）、run 启动失败或模型报错（stopReason 非 `completed`）都会落一条派生的 `orchestrator-failure:<feature>` 行（`stage=person`、`waitsFor=blocked`，标题带原因与 “Re-authorize or retry”）；终态 run 缺少合法 report 行时另落 `orchestrator-report-missing:<feature>` 行并保留编排者实际结尾文本。编排者没有启动 run 就终止时，它那张未启动的 grant 会被撤销（reason `orchestrator-failed`），之后总控可以重新授权，不会被“同 feature 仅一张有效 grant”卡住。成功的 delegate 或成功的 start 会清除该行；编排者失败不改票的执行状态。

### 总控会话与跨 Workspace 调度

- 插件数据 `portfolio-controller.json` 里固定**唯一一个**总控会话（一个安装/profile 一个）：`{ sessionId, name: "portfolio-controller", createdAt, updatedAt, promptedAt?, dshWorkspaceId? }`。它不是任何 Workspace 的 Domain Lead，`workspaces.json` 的 `planningSessionId` 从不指向它；它不按 cwd 解析 Workspace。面板的「总控会话」入口（`superagent-workspace` action `controller-session`）确保该会话存在并返回其 id 供面板打开，首次创建时注入一次总控简报。
- 总控在 DSH 侧栏里有一个固定标题 **SuperAgent Portfolio Control** 的 DSH 工作区分组（英文标题，不按语言切换）。总控 `ensure` 用 `workspaceController.create({ path: 总控 cwd })` 登记/复用该 DSH 工作区，首次创建时 `rename` 成这个标题，通过 `workspaceRegistry` 把总控会话 `attachSession` 进去（已有的总控会话也补），并用 `workspaceController.insertBefore(总控工作区 id, 当前顺序第一个)` 置顶；只在第一次创建/补齐这个分组时置顶一次，之后重复 ensure 不再重建、不再 attach、不再改顺序，用户改名或拖动后不强行改回，用户删掉该工作区后下次 ensure 缺失重建。该 cwd 已有别人建的 DSH 工作区时复用它、只 attach 并置顶，不改它已有的标题；`workspaceController` / `workspaceRegistry` 不可用时跳过这一块，不影响总控会话本身的创建。这个 DSH 工作区与插件自己的 Superagent Workspace（`workspaces.json`）是两回事，`dshWorkspaceId` 只记在 controller 记录里。
- 总控是普通（非 subagent）会话，只拿白名单 `read` / `glob` / `grep` / `ask_user_question` 与 `superagent_portfolio`（`ask_user_question` 只问人不改状态，用于 `/workspace-dispatch` 的多选卡与歧义候选选择）。其它工具（`superagent_task`、`superagent_context`、`superagent_run`、`superagent_workspace` 等）被拒为 `PORTFOLIO_CONTROLLER_TOOL_NOT_ALLOWED`；`superagent_portfolio` 只允许 `workspaces` / `dispatch_options` / `need_you` / `status` / `authority_status` / `delegate` 与批次 action `batch_authorize` / `batch_status` / `batch_open` / `batch_revoke` / `batch_advance`，其它 action 被拒为 `PORTFOLIO_CONTROLLER_ACTION_FORBIDDEN`。Worker、编排者和普通领域主责不能调用 `superagent_portfolio`；Worker 策略不变。
- `superagent_portfolio`：`workspaces` 列出 Workspace；`dispatch_options` 只读列出已知需求（`options`）或按 `shortIds` 解析 `{workspaceTitle}.{feature}` 短标识（唯一命中给完整 root；`ambiguous` 返回带完整路径的全部候选；`unresolved` 如实报告），供 `/workspace-dispatch` 的多选卡与歧义选择使用；`need_you` 跨 Workspace 聚合 person 阶段票（只读派生，可带 `workspace` 过滤）；`status` 跨 Workspace 读 run 状态（可带 `workspace` / `feature` 过滤）；`authority_status` 读持久的 run 权限（生效 / 撤销、范围、授予者与时间，以及 spec 的未决项）；`delegate` 为「生效 run 权限范围内」或「已授权批次中仍 pending」的 `(workspace, feature)` 派编排者（取并集，见下）；`batch_authorize` / `batch_status` / `batch_open` / `batch_revoke` / `batch_advance` 管批次（见下）。每个跨 Workspace 调用都显式带 `workspace` root，**不带 cwd 绑定**；`withPortfolioControllerWorkspaceBinding` 只在总控的精确 Session id 上用显式 root 查插件自己的 Workspace 记录。
- 总控 delegate 先只读校验该 feature 有 `.scratch/<feature>/spec.md` 且**需要一次 run**（`featureNeedsRun`：ready / 待集成 / 待重验三者之一，不只是 ready 票），并确认该 pair 在生效 run 权限范围内或是一个已授权批次的 pending 项（取并集，见下）；随后 Host 签发总控自己的 run grant（`authorizedBy` = 总控，`workspace` = 该 root，`feature` = 该 feature），不依赖调用方 cwd、也不要求逐条人类命令，再派生绑定该 grant 的编排者。编排者启动时 `orchestratorGrantRoot` 用 grant 的 `workspace` 根，且接受 `authorizedBy` 为该 Workspace 领域主责 **或** 已记录的总控；校验失败仍然拒绝，绝不启动 run。
- 总控只调度不定义：建票、改验收/权限边界、写 Context 权威等定义权动作都被白名单拒绝；定义权仍在每个 Workspace 的领域主责。

### 批次授权与批次记录

- 人在总控会话里用一条 `/workspace-dispatch` 命令授权一个或一批 `(workspace, feature)`：不带参数时总控用只读 `dispatch_options` 取得全部已知 Workspace 与需求，用一张 `ask_user_question` 多选卡（`multi_select: true`）让人选（选 1 个 = 单条批次，选多个 = 批量批次）；带参数时解析 `{workspace}.{feature}` 短标识，`{workspace}` 用 Workspace **title**、不是目录路径（`/workspace-dispatch feat-superagent-v2.environment-panel`），也支持 `all ready`（`/workspace-dispatch all ready`）与 `revoke <batchId>`（`/workspace-dispatch revoke <batchId>`）。短标识经 `dispatch_options` 的 `shortIds` 只读解析：唯一命中给出完整 root；命中多个同名 Workspace 时不失败，`ambiguous[].candidates` 展开每个候选的完整路径，人用 `ask_user_question` 选了之后才执行；`unresolved` 如实报告、不猜路径。该 skill 仅人可调用（`modelInvocable: false`），旧名不再注册；Host 从该总控会话的日志认出这次显式调用并消费它的 invocation seq（`sessions[<controller>].consumedInvocationSeq`），模型凭空发起的授权或重放同一次调用被拒为 `human-invocation-required` / `human-invocation-consumed`。单条与批量都调用 `batch_authorize`、写同一份 Host 批次记录。
- 授权前 Host 只读校验每一项：Workspace 是插件已知 root、feature 有 `.scratch/<feature>/spec.md` 且**需要一次 run**（`featureNeedsRun`：ready / 待集成 / 待重验）；`all ready` 枚举所有已知 Workspace 中满足这一条的 feature，并跳过已在 pending / started 批次项里的 feature。同一命令里的重复 pair、仍被 pending / started 批次项占用的 pair 会被拒（`invalid-request`）。
- Host 把批次写进插件数据 `batches.json`（`version: 1`）：`batches[<id>] = { id, createdAt, updatedAt, authorizedBy, invocationSeq, allReady, revokedAt?, endedAt?, items }`，`items[]` 每项记录 `id / workspace / feature / status / submittedAt / expiresAt`，以及开工或终态时的 `grantId? / orchestrator? / orchestratorName? / startedAt? / finishedAt? / reviewPassedAt? / result? / stopReason? / reason? / revokedAt? / expiredAt?`。`submittedAt` 到 `expiresAt` 恰好 24 小时；`authorizedBy` 是总控 Session。
- item 状态：`pending`（已授权未开工）→ `started`（已签发该条 grant 并派生编排者）→ `completed` / `stopped` / `failed`；未开工的 `pending` 只能变 `expired`（超过 24h，任一批次读取 / 写入时扫出）或 `revoked`（人撤销）。过期 / 撤销只动 `pending`，`started` 与终态条目不受影响，已在跑的 run 照常跑完。
- `superagent_portfolio` 的批次 action：`batch_authorize`（人 `/workspace-dispatch` 后传 `items` 或 `allReady: true`）、`batch_status`（全部批次或按 `batchId` 一个；扫过期并折入 run 结果）、`batch_open`（按 `batchId` 与每条 `{ workspace, feature, plan }` 开工 pending 项）、`batch_revoke`（人 `/workspace-dispatch revoke` 后把该批仍 pending 的项变 `revoked`）、`batch_advance`（验收通过后登记通过并给出下一个 pending 项 / 批次结束，见下）。`delegate` 只能打开已授权批次中的 pending item（可带 `batchId`；只有一个匹配时可省略）；不属于任何授权批次的 `(workspace, feature)` 被拒为 `batch-item-not-authorized`。
- `batch_open` 只接受 `batchId` 那批里列出的 item：对批次外的 pair（或未知 `batchId`）直接拒绝，绝不越界。逐项只读复查 spec 与 `featureNeedsRun`（ready / 待集成 / 待重验）后，Host 为每项单独签发 run grant（`authorizedBy` = 总控 Session、`workspace` = 该项 root、`feature` = 该项 feature）并派生绑定该 grant 的编排者，把 `grantId` / `orchestrator` / `startedAt` 记在该 item 上。某条开工失败会把该条记 `failed` 并写 `reason` / `result`（`result` 以 `failed:` 开头），不影响其它条。省略 `items` 用空 plan 开全部 pending 项；对已 started / expired / revoked 的项是跳过，不会重复开工。
- `batch_status` 把 `started` 项的终态 run 结果折入：run record 的 `grantId` 与 item 的 grant 相同时，`completed` → `completed`，`stopped` → `stopped`（带 `stopReason`）；`running` 保持 `started`；编排者未能启动 run 的 Host failure（`orchestrator-failures.json` 中同 grantId）→ `failed`。`result` 是简短结果行（`completed` / `stopped: <reason>` / `failed: ...` / `expired` / `revoked`）。没有 pending / started 项时 `endFinishedBatches` 写一次 `endedAt`；`reviewPassedAt` 由 `batch_advance` 写一次（见下）。
- 重启可接：`batches.json` 与唯一的 `portfolio-controller.json` 都在插件数据里；Host 重启后总控 Session 身份不变，`batch_status` 读回同一批次（状态、提交时间、结果都在），`batch_open` 继续开工同一批中仍 `pending` 的项，不需要也不接受重复授权。批次只是授权来源，不是新的定义权：总控仍不能建票、改验收 / 权限边界、写 Context 权威。

### 总控 run 权限（portfolio-run-authority）

- 人能给总控一份**持久、可撤销、不过期**的 run 权限：范围为「全部 Workspace 的 feature」，或所选的 `(workspace, feature)` 集合。记录写在插件数据 `portfolio-run-authority.json`（`version: 1`，最多一条）：`{ id, scope, grantedBy, grantedAt, updatedAt, status, revokedAt?, revokedBy?, revokeReason? }`；`scope` 是 `{ kind: "all" }` 或 `{ kind: "selected", items: [{ workspace, feature }] }`。重新授予会替换同一条记录，不存在多条授权叠加。写入走和其它插件状态相同的串行读改写 + 临时文件 + rename；读取不缓存，Host 重启后下一次总控调用直接读回文件。
- **授权即自动调度**：Host 在总控空闲时自动扫描授权范围（`portfolio-auto-schedule.ts`）：默认每 1 秒读一次持久 run 权限、run 记录与 run grant；只枚举范围内已知 Workspace 的 feature，复用共用的起 run 判定 `featureNeedsRun`（有 `spec.md` 且 ready 票非空、或有已 `review` 待集成票、或有验证失败待重验票），跳过已在跑（`running` / `waiting-integration` / `waiting-review`）、仍持有未过期 active run grant 或 feature 级租约仍有效的 feature。命中时 Host 用 `SUPERAGENT_AUTO_SCHEDULE` 唤醒总控并列出这些 pair；总控用既有 `delegate` 逐条开工（Task Packet plan 仍由总控只读准备），无需逐条 `/workspace-dispatch`。唤醒签名 = 权限 id/updatedAt + ready pair 集合；同一签名唤醒后总控没有 `delegate` 时，Host 会在 30 秒后重发唤醒，最多 3 次（含首次），预算用尽后停止重发，并把「已唤醒未开工」的状态（`awaitingStart`、`wakeAttempts`、`maxWakeAttempts`、`candidates`、`lastWokenAt` / `nextRetryAt` 与可读消息）放在 `superagent_portfolio` 的 `status` 和 `authority_status` 输出的 `autoSchedule` 字段及消息文本里；候选集合或权限变化后签名改变，重试预算重置。投递失败仍按 30 秒退避。`worker.globalMaxConcurrent`、每 run 的 `worker.maxConcurrent`、feature 级租约和串行集成队列完全照旧，Host 不自行开 run、不绕过或提高任何上限、也不重排优先级。范围外 feature 不会被列出；正在跑或已有 active grant 的 feature 不会被再次开工。撤销后下一次扫描即停止新唤醒，在跑的 run 继续；重启后调度状态由 `portfolio-run-authority.json`、run 记录与 run grant 重新推导（不新增缓存文件），不会重复开工。 - **授权即自动调度**：Host 在总控空闲时自动扫描授权范围（`portfolio-auto-schedule.ts`）：默认每 1 秒读一次持久 run 权限、run 记录与 run grant，但逐 feature 的 `spec.md` / `issues/` readiness 扫描有指数退避——一次扫描落在空闲结果（`already-prompted` / `no-candidates`）后，下个 tick 先比较持久记录指纹（权限、run 状态、grant 状态、租约 id），不变则跳过扫描，按 1→2→4→8→16→30 秒退避后才重新探测磁盘候选集合；权限 / run / grant / 租约变化会立即重扫。
- **总控可开工的依据 = run 权限范围 ∪ 批次授权条目**：`delegate` 先读该记录；pair 在生效范围内时，即使没有任何批次也能开工（`batchId` 可省），若同一 pair 还落在某个 pending 批次项上，Host 会把该项记 `started`，批次进度不丢；pair 不在范围内时，仍必须命中一个已授权批次的 pending 项（与原来一致）。两者都不命中的 pair 被拒为 `batch-item-not-authorized`，理由同时写出「权限范围覆盖了什么 / 是否已撤销」和「没有任何已授权批次点名它」，不会只给一个笼统的拒绝。并集更细的优先级与去重规则仍待补；当前靠 Host「同一 feature 只允许一张 active run grant」保证同一 feature 不会重复开工。
- **撤销只阻止新开工**：`revokePortfolioRunAuthority` 只把记录改成 `revoked` 并写 `revokedAt` / `revokedBy?` / `revokeReason?`；重复撤销幂等，保留第一次的撤销时间。记录本身没有 `expiresAt`。已经在跑的 run 不受影响：它持有的是开办时签发的普通 run grant，run state、feature 级租约和串行集成队列都照旧，一直跑到终态。
- **run 授权只剩总控一个出口**：`superagent_run` 的 main 路径（issue、delegate、非编排者 start）只接受 Portfolio Controller Session；领域主责调用被拒为 `controller-authorization-required`，错误信息指向总控。领域主责不能调用 `superagent_worker`，也不能产生 run grant。它仍可建票、改验收标准、写 Context 权威、读状态、报 bug 与评审。旧的非总控 `delegate` 与领域主责自己签发 grant 的路径已删除，没有兼容读分支。
- **授予 / 撤销入口（人）**：`/superagent-authority`（临时命令名，最终名仍按 spec 待补）接窄 JSON：`{"action":"status"}`、`{"action":"options"}`、`{"action":"grant","scope":...}`、`{"action":"revoke","reason"?: "..."}`。`grant` 的 `scope` 是 `{ kind: "all" }` 或 `{ kind: "selected", items: [{ workspace, feature }] }`，直接写 01 的那条记录（`grantedBy` 暂记 `human`；谁能授予 / 撤销仍待补）；selected 的 `workspace` root 在授予时用 `realpath` 规范化并核对已知 Workspace（未知 root 以 `invalid-request` 拒绝），保证存下的 root 与调度器的精确匹配一致；`revoke` 走 01 的语义，只置 `revoked` 并写 `revokedAt` / `revokedBy` / 可选 `revokeReason`，只挡新开工。`options` 只读列出已知 Workspace 与 `.scratch/` 下的 feature 目录，供面板勾选。
- **面板**：「总控 run 权限」区显示当前状态、授予者 / 时间和范围（命令选的范围也在这里显示），可选「全部 feature」或按 `(workspace, feature)` 勾选后授予，并在生效时撤销。面板与命令的文字都走 `src/client/messages.ts` 的 zh / en；`superagent-authority` 命令记录另有本地化 command row。范围 UI 仍是 spec 未决项，本实现用 per-feature 勾选作为临时方案。
- **只允许人**：命令是 DSH 的 human command（`ctx.commands`），不是 Agent tool；`superagent_portfolio` 仍只有 `authority_status`，没有授予 / 扩权 / 撤销 action。每次授予 / 撤销在写记录前还会校验本 Session 日志里与本次 invocation 配对的 `command/run` 记录（`source.kind === "user"`）；没有该记录的内部 / 模型调用以 `human-command-required` 拒绝，不会写文件。
- **未决项**：human-only 命令名、范围选择 UI、谁能授予 / 撤销、扫描范围时复用哪套 ready 判定、并集优先级 / 去重细节都照 spec 记为待补（`PORTFOLIO_RUN_AUTHORITY_OPEN_DECISIONS`）。本实现只把命令名 `/superagent-authority`、per-feature 勾选和 `grantedBy: "human"` 当作临时实现选择，没有在 spec 里定案。总控仍只做调度：run 权限不带来建票、改验收 / 权限边界或写 Context 权威的能力。

### 编排者上报与自动推进

- 编排者在三种状态上报：**完成**（全部 Task done 且集成、整体 review verdict 为 `pass`）、**需要人**（person 阶段票 / blocked / needs-decision / 待回答的问题）、**失败**（run stopped 或失败，需要人重新授权或 retry）。它不调用任何发消息工具，而是把 `SUPERAGENT_REPORT completed|need-human|failed` 行写进自己的 final answer；Host 从最终返回文本里解析这一行，再按 grant 记录的授权者分发：所有 run 的授权者都是总控，因此 report 都交给总控 Session。收件人由 Host 按 grant 决定，不写死在编排者 prompt 里，也不依赖 `send_message` 是否下发。
- 上报消息首行仍是 `SUPERAGENT_REPORT completed` / `SUPERAGENT_REPORT need-human` / `SUPERAGENT_REPORT failed`，Host 会补齐 workspace、feature、grant 与编排者写的细节。上报只是状态通知，不是新授权：编排者仍不能改验收、权限或 Context 权威。重复上报无害。Host 解析到合法 report 时会把状态写到对应批次条目的 `reportState` / `reportedAt`（批次条目因此可看出 Host 确实收到了上报）。
- **上报缺失由 Host 兜底**：run 已到终态、但编排者只留了普通 final reply（没有合法 `SUPERAGENT_REPORT` 行）时，Host 记一条派生的 `orchestrator-report-missing:<feature>` need_you 行，附上编排者实际结尾文本；编排者模型崩溃（stopReason 非 `completed`）仍走原有的 `orchestrator-failure:<feature>`（`model-error`）行，该行现在也附实际结尾文本。run 仍在运行 / waiting-integration / waiting-review 时的中途 final reply 不算缺失，Host 之后还会唤醒同一个编排者。
- 总控收到 Host 分发的 `completed` 后调用 `superagent_portfolio` 的 `batch_advance`（`batchId` 必填）。Host 读插件自己的 review 状态：只有该项 run 已 `completed`、最新整体 review 的 verdict 为 `pass`、且 `reviewedTaskIds` 与当前 Task 集合完全一致（review 不 stale）时，才把 `reviewPassedAt` 写到该项（只写一次），并返回这次 `newlyPassed` 与 `passed`。它同时给出 `next`（该批次里第一个仍 `pending` 的 item：`{ itemId, workspace, feature }`）；批次没有 pending / started 项时写 `endedAt` 并返回 `ended: true`。
- 通过验收 → 总控在答复里向人报告通过，再用 `batch_open` 带上下一项的 Task Packet 计划开工 `next`，批次因此继续往下跑；没有 `next` 时报告批次结束，不再开项。`batch_advance` 自己不派发：plan 由总控按该 feature 的 Task 票只读准备，Host 不新增定义权。
- 一个 feature 需要人时，其它 feature 照常跑：`need-human` 上报只让总控用跨 Workspace 的 `need_you` 读出该票（只读、派生）并把它转述给人（Workspace、feature、票号、在等什么），不 revoke / stop / 等待别的 item；每个 feature 有自己的编排者和 feature 级租约。
- 幂等：`reviewPassedAt` / `endedAt` 都只写一次；重复 report 后再 `batch_advance` 的 `newlyPassed` 为空、`next` / `ended` 不变。重复推进只会走 `batch_open` 的既有 pending 检查：已 started / terminal 的项被跳过，批次结束后 `batch_open` 返回没有 pending 项可开，绝不重复 delegate 或签发新 grant。

### 领域主责的唤醒与修复请求

- **唤醒目标就是该 Workspace 的领域主责**：`workspaces.json` 记录里的 `planningSessionId`。唤醒复用自动调度的同一调用形态（`sessionController.prompt`，`mode: "queue"`），冷会话随队列里的 prompt 恢复；不新造通道，也不引入周期 tick。
- **事件驱动、合并投递**：票执行状态写入后转入 `blocked` / `needs-decision`、`need_you` 盘点集合与上次快照不同、总控写入一条修复请求，这三种事件都把该 Workspace 标记为 pending；250ms 去抖窗口内只做一次汇总，同一清单只叫一次，空清单不唤醒。Host 启动时额外做一次全量盘点，补上停机期间错过的变化；清单不变不重复叫，投递失败由下一次事件或启动盘点重试。
- **消息可解析**：首行 `SUPERAGENT_REPAIR`，第二行 `SUPERAGENT_REPAIR_ITEMS <json>`（机器可读条目：`kind: "ticket"` 的票行与 `kind: "request"` 的请求行），随后是人类可读摘要。领域主责忙（`agent.status !== "idle"`）时仍以 `queue` 模式投递：不打断当前轮次，也不丢弃。
- **修复请求台账**：插件数据 `repair-requests.json`（`version: 1`，与 `runs.json` / `batches.json` 并列，沿用同一套串行读改写 + 临时文件 + rename）。每条记录带 `workspace / feature / task / kind / risk / status / phenomenon / evidence / suggestion / createdAt / requestedBy`，结算时补 `settledAt / settledBy / resolution`；去重键是 `(workspace, feature, task, kind)`，同键再来只刷新现有 `open` 那条，不新增条目。
- **写权限按角色切开**：只有总控能写 `open`（`superagent_portfolio` 的 `requestRepair`）；只有该 Workspace 的领域主责能把它结算成 `accepted` / `rejected` / `stale`，`accepted → open` 这类反向转移被拒，终态不可重开。
- **风险分两档**：`routine`（票定义与状态、工作区文档、解小冲突、调配置值）总控可直接请求；`major`（改授权边界、大重构、动主分支）同时产生一条带「需审批」的 need_you 行、**不进入执行**，直到人在对话里明确批准，领域主责才执行并把结果记入台账；驳回记 `rejected` + 理由。领域主责不能替人批准 `major`，也不能把 `major` 当 `routine` 自行执行。
- **人主动拉取有两个入口**：人直接说话（如「看看有什么要处理的」）时，领域主责用 `superagent_repair` 工具读同一份台账与清单；显式命令 `/workspace-repair`（human-only：`userInvocable: true` / `modelInvocable: false`，并加入 Worker 的插件 skill 禁用列表）打印三段——当前 `open` 请求（按 workspace / feature / 票分组，带风险档、现象、证据与建议）、待办清单摘要（blocked / needs-decision 票 + 带等人的 need_you 行）、最近已结算的 `accepted` / `rejected` / `stale` 各一条示例。`superagent_repair` 的读路径只读：不改票、不改请求、不改 run 状态（可能清理派生状态，如 need_you 读路径清掉过期的 orchestrator-failure 行）；它的 `settle` 动作会写台账，且只允许该 Workspace 的领域主责把 `open` 结算为 `accepted` / `rejected` / `stale`，带 `resolution` 与 `settledBy` / `settledAt`，终态不可重开；总控只能写 `open`，调用 settle 被拒。闭环是：总控提 `major` 请求 → 进 need_you 标「需审批」→ 人批准 → 领域主责 settle 结案。输出不含当前时间，重复执行结果一致。
- **与总控调度、自动调度的边界**：修复请求是**建议**，不是派活指令、不是授权，也不消耗 run 权限或批次条目。总控仍只有 `read` / `glob` / `grep` / `superagent_portfolio`，不能改票、改文件或改代码；`requestRepair` 不签发 run grant、不写 run state。自动调度仍只按「run 权限范围 ∪ 批次授权条目」枚举 ready feature 并唤醒总控；唤醒领域主责与这条调度链彼此独立：唤醒只让领域主责处理定义类问题（改票、补验收、补文档），开工仍要经 run 权限 / 批次与编排者，Host 不因修复请求自动开工，也不绕过任何并发上限。

### 调度语义与鲁棒性

- **等待语义**：票等执行、feature 等依赖、run 等 verifier 各有独立状态；`waitingOn` 只对「人真的能推进」的对象生成，`waiting-for-human` 单独成状态，不混进「等我处理」。
- **依赖图**：票图（`Blocked by`）与 feature 图（spec 的 `Depends on`）都是派生态，每次读取重建。成环、悬空、跨 Workspace 都会给出可读路径并拒绝起跑；全 `done` 的陈旧环只作提示，不算死锁。
- **一张票卡住不停整条 run**：失败票进 `blocked` 并继续派其它就绪票；`dropped` 只由人给，级联停止依赖方并各立一张 `prerequisite-dropped` 的阻塞票。
- **运行中吸收新票**：定稿的票进入当前 run 的下一轮派发，无需重启；唤醒记录持久化，Host 重启后按幂等规则恢复。
- **验证期干扰判 superseded**：验证期间 HEAD 被推进或工作树变脏，这一轮验证不计失败，重排后重跑，不把并发噪声当代码缺陷。
- **唤醒与队列可见**：唤醒前按真实状态剔除已终结条目；队列项记录阶段、心跳与输出尾部，面板一行摘要（在等什么、等了多久），细节进 Session 事件流而不进模型上下文。

### 经验与卫生（process-hygiene）

- **失败归因**：每次失败/返工可记 `cause`（`environment` / `definition` / `code` / `race` / `other`），空值即未分类，不推断。
- **经验池**：建票时按写范围与标题检索同类历史（最多 3 条）；同一 `(cause, 文件)` 类累计 ≥3 次即升级为「检查候选」，并写明升级理由与失效条件。
- **文档预算与归档**：`spec.md` ≤200 行或 8KB、票 ≤60 行；feature 归档时生成 `SUMMARY.md` 并冷存原文档，归档后仍可检索。
- **卫生巡检**：只读状态算计数（超预算、悬空引用、可归档），只计数不推送，明细按需索取。

### 恢复与收尾

- `superagent_recover`：Host 重启/插件重载后扫描 running Task，回收持有者已不在或心跳超时的陈旧租约（原因写进 warnings），读取 Worker Session 最终 Report；有效则记录并映射状态，无效/缺失记为 failed。幂等，只按已有 Worker Session 日志结算：不重建编排者会话、不重新派工、不合并、不回滚、不清理。
- `superagent_review`：仅当 feature 所有 Task `done` 且已集成时，做且只做一次整体 code review（该 feature 的编排者或领域主责自己做，或派只读辅助 subagent），按工作区约定落盘并在最后完成的 Task 中引用；findings 转新 Task 或报告给人，绝不伪装 pass。编排者可调用 `status` / `record`（findings 文本）/ `auxiliary`，但 `findingTasks` 与 `close_issues` 被拒；领域主责不再被要求做这个 feature 的整体 review，仍保留定义与 Context 权威，并可用 `findingTasks` 建票、在人显式授权后 `close_issues`（见「Bug 反馈」）。记录 review 时 Host 还会结算停在 `waiting-review` 的 run：`pass` → `completed`，`findings` → `needs-decision`，并把 grant 作废。
- 收尾摘要：已完成 Task、未决问题、未修复 bug 票、可关闭外部 issue、保留的工作树/分支、人工下一步；不做 bug 数量统计，不加阻塞发布标记；最终 PR/合并与外部关单均由人决定。

## 已知限制

- **归档不能清理 subagent 列表**：`archiveSession` 对 subagent 只做 `installSubagentArchiveAdmission`（`dsh-subagent/src/archive-admission.ts`）登记的三件事：检查该会话下活跃的 subagent、归档时取消它们、阻止已归档祖先下的后续模型步骤；它不移除 `subagentCatalog` 条目（catalog 是父级拥有的投影，与归档集合是两套），所以归档清理不了子智能体列表。每个 subagent 是持久 session log，DSH 不会自动清理（`maxActiveSubagents` 默认 8 只限同时在线，不限累计历史）；这是已知边界，不是缺陷。列表长度靠本插件的「运行」活动分栏按 run 聚合（一条 run 一行，项数不随 Worker 数增长）和 DSH 自带的分栏折叠兜底：全部活动分栏合计超过 10 项时按被折叠项总权重从低到高折叠，每栏保留最多 4 条活跃项 + 展开 / 收起。本插件不实现归档 / 清理逻辑，也不改 `subagentCatalog`。
- **「子智能体」栏的状态**：DSH 按 Session turn 是否结束推导——turn 结束显示「完成」，未结束显示 running。`waiting-integration` 时编排者在 start 内阻塞等待、turn 不结束 → 显示 running；`waiting-review` 时 Host 把评审提示 steer 进同一个 turn，turn 也不结束 → 同样显示 running；只有编排者忽略提示结束 turn 后、post-turn fallback 唤醒前才可能短暂显示「完成」。run 的真实状态请看「运行」活动分栏（waiting 会明确显示，挂起时绝不显示 done）。

## Host 配置要求

run 的编排者是总控派生的子 Agent 会话（depth 1），它再派 Worker（depth 2），因此 Host profile 必须把 `subagent.maxDepth` 提到至少 2（DSH 默认是 1）。同时建议把 `subagent.maxActiveSubagents` 设为 24（DSH 默认是 8）：`waiting-integration` 时编排者在 `superagent_run start` 内阻塞等待、turn 不结束，会持续占用一个 DSH active child 名额，整棵 subagent 树共享的 ActivationPool 需要更大的池子。例如在 profile 的 `cordis.patch.yml` 写：

```yaml
- id: subagent
  config:
    maxDepth: 2
    maxActiveSubagents: 24
```

插件遵守 Host 的深度与容量策略，不会自行提高。不足时 `superagent_run action delegate` 会返回可读错误 `subagent-depth-insufficient`（说明当前 `subagent.maxDepth` 值并提示至少 2），不会静默失败，也不会签发 grant 或启动任何子会话。Worker 自己还需要辅助 subagent 时同样依赖这个 ≥ 2 的设置。

插件 Config 还提供运行租约心跳参数：`run.heartbeatIntervalMs`（默认 10000，最小 100）和 `run.heartbeatTimeoutMs`（默认 30000，最小 200，必须大于间隔）。live run 按间隔写入 run state 与租约心跳；超过超时即视为陈旧租约，可被回收并报告原因。

Worker 并发由 `worker.maxConcurrent`（默认 3，正整数）与 `worker.globalMaxConcurrent`（默认 6，正整数）共同约束：前者限制单个 run 的在飞 Worker 数，后者限制本 Host 内跨所有 run 的 Worker 总数（含直接 `superagent_worker` 派发）；DSH subagent 容量限制照旧独立生效。超过全局上限的派发进入 FIFO 队列而不是报错，run 记录的 `waitReason` 与结果 `warnings` 写明等待原因。

插件 Config 的 `verify` 按仓库槽位配置集成后的全量验证：

```yaml
verify:
  timing: each            # each（默认，每张票集成后）| closeout（全部集成后、整体 review 前）
  repos:
    repo-a:
      command: mise exec -- pnpm check
      timeoutMs: 600000   # 默认 600000
```

某个槽位没有 `repos` 条目＝该仓库未配置、不运行；`command` 为空或 `timeoutMs` 非正数会在验证时给出可读失败而不是静默跳过；`verify.timing` 只接受 `each` / `closeout`，非法值使插件加载失败。验证命令按仓库槽位映射，集成哪个仓库就在哪个仓库的 requirement worktree 里运行，失败归因到那个仓库。

## 开发

工具链由仓库根的 `.mise.toml` 固定（Node 24.22.3、pnpm 12.6.0）：

```sh
mise install
pnpm install
pnpm check
```

`pnpm check` 包含类型检查、Client 构建、单元/Client 测试，以及在真实 DSH 运行时中运行的 Host 契约测试；后者需要当前 DSH 环境提供的 `DSH_NODE_EXECUTABLE`。本插件不需要 Python 或 uv。验证分两层：Worker 只跑与本次改动相关的测试加 build/typecheck；集成成功后由 Host 按 `verify` Config 运行全量命令（未配置不跑）。`pnpm check` 仍是维护者提交前的完整套件。

`pnpm test` 会先清理 `.test-build` 再编译测试，避免已删除测试的旧编译产物继续执行。

`main` 是保护分支：任何改动（包括文档）都从 `feat/*` 或 `fix/*` 分支提交 PR 合并，不要直接 push 到 `main`。

## 需求文档

需求、spec 与决策记录存放在本插件的需求 Workspace 中，不放在本仓库。
