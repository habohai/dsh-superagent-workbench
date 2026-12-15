# Superagent 工作台

在 DeepSeek Harness 里，把一个需求做成可初始化、可交接、可编排的工作区。

- **Workspace**：需求目录持有仓库 Worktree、文档和上下文记录；面板提供固定的初始化入口。
- **Context**：初始化写首条上下文记录；主会话进入 Workspace 时得到一份有预算的 context brief，而不是整份聊天记录。
- **Task / Worker**：Task 复用 `.scratch/<feature>/issues` 的票；主控为每次执行生成最小 Task Packet，Worker 在独立任务工作树中执行并返回结构化 Report。
- **运行**：人显式调用 `/workspace-run` 后，主控按任务图和并发上限循环派工、集成和记录；失败保留现场，最终由人决定 PR 和合并。

本页会在对应功能实现并验证后更新；当前仓库从官方 DSH 插件底座开始构建。
