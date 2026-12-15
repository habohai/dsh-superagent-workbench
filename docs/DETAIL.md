# Superagent 工作台

在 DeepSeek Harness 里，把一个需求做成可初始化、可交接、可编排的工作区。

- **Workspace**：需求目录持有仓库 Worktree、文档和上下文记录；面板提供固定的初始化入口。
- **Context**：初始化写首条上下文记录；主会话进入 Workspace 时得到一份有预算的 context brief，而不是整份聊天记录。
- **Task / Worker**：Task 复用 `.scratch/<feature>/issues` 的票；主控为每次执行生成最小 Task Packet，Worker 在独立任务工作树中执行并返回结构化 Report。
- **运行**：人显式调用 `/workspace-run` 后，主控按任务图和并发上限循环派工、集成和记录；失败保留现场，最终由人决定 PR 和合并。

当前已实现 Workspace 入口、初始化范围与提示生命周期、上下文记录账本与 context brief、Task 票状态与任务工作树：识别并校验现有 Workbench 布局、只读导入、创建最小布局并注册 DSH 项目、主会话绑定与显式接管、右侧栏面板的创建/导入/进入入口；固定的四类初始化范围（无默认值，范围 2 可选需求来源）由面板固定表单、`superagent_init` 工具和 `/workspace-init` skill 共用同一 Host 操作，新 Workspace 的提示最多自动展示一次，跳过/关闭/超时都记为已展示，面板路径创建或复用绑定主会话并发送固定初始化 prompt，Agent 工具路径用固定问题询问后返回继续 `workspace-init` skill 的固定指令；范围 4 只记录选择状态，不写工作区文件或上下文记录；插件状态会与最近初始化 Context record 比对并在冲突时报告，保留文件事实。范围 1 的内容执行由 `superagent_init execute` 完成：插件发起固定五个人答槽位加启动命令探测确认的结构化提问（10 分钟超时按跳过处理、迟到答案不回填），只填 `AGENTS.md` 中仍为空或含 `<!-- TODO -->` 且标记仍在的槽位，已有值不覆盖、删除标记视为人接管，缺失文件才创建模板，完成后经共享写入器追加一条范围 1 初始化 Context record，不创建/修改 PRD、design 或现状笔记。范围 3 侦察已实现：`superagent_init` 的 `recon` 动作只读现有仓库与文档，写一份不覆盖同名的带日期现状笔记，并通过共享初始化记录 helper 追加范围 3 的初始化 Context record（笔记发现保持 agent 推断），不调用需求引导也不创建或修改 PRD/design。绑定主会话向 `docs/notes/context.md` 追加记录并原子标记取代关系（Worker 不能使用上下文写工具）；绑定主会话在进入/激活 Workspace 时收到一次不超过 500 token 的 context brief（只含仓库/分支、关键文档与索引指针、最近最多 5 条上下文记录；Worker 永不接收或获得只读 brief 工具；也可通过 `superagent_context_brief` 按需读取同一份规则生成的 brief）；权威规则补充：已确认记录不能被 agent 推断记录取代，旧文件中若有此类取代，brief 会把原人确认记录视为有效并标记不一致；`.scratch/<feature>/issues` 的 Task 票执行状态、`Blocked by` 就绪解析和 Report 摘要/引用追加；也实现了按 Task × repo 创建/复用/清理隔离任务工作树与 `task/<feature>/<NN>-<slug>` 分支（创建前检查需求工作树干净、任务分支从需求 HEAD 建立、只有集成成功且工作树干净时才清理），以及按 Task 校验/生成五块 Task Packet（真实资源、仅人确认的 Context record 事实、权限/工具与只读任务）。初始化内容执行（范围 2）、Worker 启动与 Report、集成与运行循环按后续票实现。
