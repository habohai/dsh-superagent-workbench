# Superagent 工作台 — 客户端与面板

[English](client.en.md) | 中文

返回 [DETAIL 索引](../DETAIL.md)。本文件只覆盖「Workspace 入口与面板」；跨域通识（工具与 skill、数据与状态、权限与安全边界、Host 配置要求、已知限制）见索引页。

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
- DSH 会话面板「环境」分栏的仓库行：本插件注册 `conversation.session.panel.environment.row`（id `superagent.environment.repositories`，order 10，在内置 project 行之后、forge 的检出 / 本地变更 / 连接行 20/30/40 之前），按 `WORKSPACE.md` 仓库表的类型分组渲染三行——开发仓库（每个仓库显示当前分支与干净/脏）、契约仓库（`契约 tag` 列记录的最新 tag 及其 commit）、参考仓库（只列名字）。仓库表用现有 `parseRepositoryContractTable` 解析，类型列缺失或无法识别时按 `dev`；没有仓库表、Workspace 未知或未绑定时返回空且不渲染行。数据只来自只读 `repositories` action（与其他只读读取同一个 `GET /superagent-workbench/api/read` 路由和默认 admission），只读 `WORKSPACE.md` 与本地 Git（`rev-parse` / `status --no-optional-locks`），不 fetch、不比较 tag 是否落后主干、不走 `superagent-workspace` 命令协议（没有命令回退）；不修改、不隐藏 forge 的连接行。文案走 `src/client/messages.ts` 的 zh/en 字典。
- 面板、页签、初始化范围名称/描述、客户端错误和面板 Host 操作错误跟随 DSH 全局语言（zh/en；其他语言回退英文）；Host 命令错误保留原始英文 message，en 显示原文、zh 显示中文说明。
- 工具/参数 description、skill description 和命令 description 在插件加载时读取 DSH settings 的 `locale.preference` 选择 zh/en；切换语言后重启 DSH 生效。skill 正文、工具结果/错误与非面板 Host 错误仍为英文。
- 在 Web 与 DSH Desktop 上，面板自动打开检查与挂载/切换会话的只读 `overview`、`init-status`、`need-you` 走可选 `webServer` 注册的只读前缀路由 `GET /superagent-workbench/api/read`；route 只接受 `overview`、`init-status`、`need-you` 与 `repositories`，按请求中的当前 Session id 解析 live Agent（不创建 Agent），复用 `WorkspaceOperations` / `InitOperations` / `TaskOperations` 的现有读取且不写状态；`need-you` 调用 `TaskOperations.needYou`，要求当前 Session 是该 Workspace 的绑定主会话，返回 `{ workspace, tasks }`（跨 feature 的 `stage === 'person'` 票）且不接受 path。自动打开与面板仍共享 overview store 和一次 attach 读取，只读读取不产生 `command/run`。Client 只在 HTTP(S) origin 或 DSH Desktop 应用 origin `dsh-app://app` 上建立同源读 transport：Web 用同源 HTTP(S) fetch，Desktop 用同源 fetch 经 Desktop 的 `dsh-app` 协议桥转发到已认证 Host；其他 origin（`file:`、`data:` 等）不建立 transport。`webServer` 缺失、route 未注册/不可用或传输失败时，Client 回退到现有 `superagent-workspace` 会话命令（base-only Host 行为不变），`need-you` 也同样经该命令的 `need-you` action 回退；`repositories`（环境仓库行）只走只读路由、没有命令回退，路由不可用时不渲染仓库行；认证失败、无效请求、Session 不在线等真实错误直接显示、不回退。写操作（创建/导入/进入/接管/释放）与 `init-claim`/`init-select` 仍走会话命令并保留命令记录；全局 Workspace 列表仍对整个插件可见，未按当前 Session 过滤。
- 会话时间线中保留的 `superagent-workspace` 写命令（创建/导入/进入/接管/释放）与 `init-claim`/`init-select` 记录使用 `conversation.chat.commandview` 槽位按命令名注册的自定义行，只改 Client 展示：标题为本地化「Superagent 工作台」，摘要按 action 给出，成功/运行中/错误/坏 JSON 均有可读回退且不把原始单行 JSON 当作默认摘要；每行的原生 button 可键盘展开/收起，展开后显示操作说明、格式化请求 JSON 与格式化返回 JSON。另按 `superagent-authority` 命令名注册 `AuthorityCommandRow`，用本地化摘要展示授予 / 撤销记录；未注册其他命令的视图，不改变命令输入/输出、错误信封、记录内容、写/claim 路由与只读远程通道；Client 仍不导入 DSH Client runtime 包。
