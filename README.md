# dsh-superagent-workbench

`dsh-feature-workbench` 的完整继任者，按 DeepSeek Harness 官方插件契约从零开发。

- **Workspace** 是需求的资源事实层：保存仓库 Worktree、文档和上下文记录。
- **主控**是绑定 Workspace 的主会话，负责初始化、任务拆分、资源分配、验收和集成。
- **Worker** 是一次临时 subagent 执行，只拿 Task Packet 和分配的上下文。
- **旧插件** `dsh-feature-workbench` 保持稳定，只修 bug；本插件不在运行时依赖它。

已实现 Workspace 入口与主会话绑定、固定初始化范围选择与提示生命周期、`workspace-init` skill、范围 1 的固定需求引导与 `AGENTS.md` 补齐（`superagent_init execute` 询问五个固定人答槽位和探测出的启动命令确认，只填空槽/待补槽并追加范围 1 初始化记录）、范围 3 侦察现状笔记、上下文记录账本与 context brief、Task 票执行状态、任务工作树与 Task Packet 校验、Worker 启动与结构化 Report、Task 集成/校验/清理，以及 `/workspace-run` 编排（人类专用 skill 与 `superagent_run` 工具、显式启动门禁、就绪 frontier 与并发上限、每 Task 一次自动重派、停止保留现场、agent 推断待确认 Context 记录），Host 重启/插件重载恢复（`superagent_recover` 工具：扫描 running Task，读取 Worker Session 最终 Report，有效则按 T12 规则记录并映射执行状态，无效/缺失则置 failed；不重复派工、不合并、不回滚、不清理未提交现场、不改 triage Status，追加 agent 推断待确认 Context record 并明确人工跟进条件）。初始化范围 2 的内容执行与最终整体 review 按后续票实现。

需求、spec 与决策记录存放在本插件的需求 Workspace 中，不放在本仓库。

## 开发

工具链由仓库根的 `.mise.toml` 固定（Node 24.22.3、pnpm 12.6.0）：

```sh
mise install
pnpm install
pnpm check
```

`pnpm check` 包含类型检查、Client 构建、单元/Client 测试，以及在真实 DSH 运行时中运行的 Host 契约测试；后者需要当前 DSH 环境提供的 `DSH_NODE_EXECUTABLE`。本插件不需要 Python 或 uv。
