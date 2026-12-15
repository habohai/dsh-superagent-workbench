# dsh-superagent-workbench

`dsh-feature-workbench` 的完整继任者，按 DeepSeek Harness 官方插件契约从零开发。

- **Workspace** 是需求的资源事实层：保存仓库 Worktree、文档和上下文记录。
- **主控**是绑定 Workspace 的主会话，负责初始化、任务拆分、资源分配、验收和集成。
- **Worker** 是一次临时 subagent 执行，只拿 Task Packet 和分配的上下文。
- **收尾**：所有 Task 完成后只做一次整体 code review（主控或只读辅助 subagent），结果落盘并向人汇报；最终 PR 和合并由人决定。
- **旧插件** `dsh-feature-workbench` 保持稳定，只修 bug；本插件不在运行时依赖它。

已实现 Workspace 入口与主会话绑定、固定初始化范围选择与提示生命周期、`workspace-init` skill、范围 1 的固定需求引导与 `AGENTS.md` 补齐（`superagent_init execute` 询问五个固定人答槽位和探测出的启动命令确认，只填空槽/待补槽并追加范围 1 初始化记录）、范围 2 的 PRD/design 初稿与需求来源（仅缺文件时起草、未知项标待补）、范围 3 侦察现状笔记、上下文记录账本与 context brief、Task 票执行状态、任务工作树与 Task Packet 校验、Worker 启动与结构化 Report、Task 集成/校验/清理，以及 `/workspace-run` 编排（人类专用 skill 与 `superagent_run` 工具、显式启动门禁、就绪 frontier 与并发上限、非 done Report 后至多一次预授权有界修复重派（repair 仅可补已确认 Context fact 引用或重新确保既有 Task worktree，不能扩大 scope/验收/权限/仓库/写边界；无可用 repair 即停止并保留现场）、run 与 recovery 共享 per-Workspace 活动租约（live run 期间恢复/重叠 start 被拒绝）、停止保留现场、agent 推断待确认 Context 记录）。整体收尾由 `superagent_review` 提供：仅当 feature 的所有 Task 都 done 且已集成时做且只做一次整体 code review（主控自己做或派官方只读辅助 subagent，不建 Review Task 或 Worker），按工作区评审约定落盘（PR 前 `.scratch/<feature>/reviews/<agent>.md`，有 PR 时 `docs/pr/<n>/review-<agent>.md`），在最后一个完成 Task 的记录中引用，发现的问题转成新 Task 或报告给人，并给出包含已完成 Task、未决问题、保留工作树/分支与人工下一步的收尾摘要；不自动改实现、不创建 PR、不 push、不合并主干。Host 重启/插件重载恢复（`superagent_recover` 工具：扫描本 Workspace/feature 的 running Task 及其 Worker Session 引用，读取 Worker Session 最终结构化 Report，有效则按 T12 规则记录并映射执行状态（done→review），无效/缺失则记录 failed；幂等、跳过已 done Task，不启动 Worker、不合并、不回滚已集成合并提交、不清理工作树/分支/未提交内容、不改 triage Status，保留现场并在结果与 agent 推断待确认 Context record 中明确人工跟进条件；与 `/workspace-run` 共享同一 per-Workspace 活动租约，live run 期间拒绝恢复，避免重分类活动 running Task 或重复 Report）。

需求、spec 与决策记录存放在本插件的需求 Workspace 中，不放在本仓库。

## Host 配置要求

Worker 本身位于 DSH 的 subagent delegation depth 1；若 Worker 还需要辅助
subagent，Host profile 必须把 `subagent.maxDepth` 提到至少 2（DSH 默认是 1）。
例如在 profile 的 `cordis.patch.yml` 写：

```yaml
- id: subagent
  config:
    maxDepth: 2
```

插件遵守 Host 的深度与容量策略，不会自行提高；没有这个设置时 Worker 仍可正常
执行，只是不能派生辅助 subagent。

## 开发

工具链由仓库根的 `.mise.toml` 固定（Node 24.22.3、pnpm 12.6.0）：

```sh
mise install
pnpm install
pnpm check
```

`pnpm check` 包含类型检查、Client 构建、单元/Client 测试，以及在真实 DSH 运行时中运行的 Host 契约测试；后者需要当前 DSH 环境提供的 `DSH_NODE_EXECUTABLE`。本插件不需要 Python 或 uv。
