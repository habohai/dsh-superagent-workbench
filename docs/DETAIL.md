# Superagent 工作台

在 DeepSeek Harness 里，把一个需求做成可初始化、可交接、可编排的工作区。

- **Workspace**：需求目录持有仓库 Worktree、文档和上下文记录；面板提供固定的初始化入口。
- **Context**：初始化写首条上下文记录；主会话进入 Workspace 时得到一份有预算的 context brief，而不是整份聊天记录。
- **Task / Worker**：Task 复用 `.scratch/<feature>/issues` 的票；主控为每次执行生成最小 Task Packet，Worker 在独立任务工作树中执行并返回结构化 Report。
- **运行**：人显式调用 `/workspace-run` 后，主控按任务图和并发上限循环派工、集成和记录；失败保留现场，最终由人决定 PR 和合并。

当前已实现 Workspace 入口、上下文记录账本、Task 票状态与任务工作树：识别并校验现有 Workbench 布局、只读导入、创建最小布局并注册 DSH 项目、主会话绑定与显式接管、右侧栏面板的创建/导入/进入入口；绑定主会话向 `docs/notes/context.md` 追加记录并原子标记取代关系（Worker 不能使用上下文写工具）；`.scratch/<feature>/issues` 的 Task 票执行状态、`Blocked by` 就绪解析和 Report 摘要/引用追加；也实现了按 Task × repo 创建/复用/清理隔离任务工作树与 `task/<feature>/<NN>-<slug>` 分支（创建前检查需求工作树干净、任务分支从需求 HEAD 建立、只有集成成功且工作树干净时才清理）。初始化范围与 context brief、Task Packet、Worker 与集成能力按后续票实现。
