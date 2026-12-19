# Superagent 工作台 — 仓库与主干

[English](repos.en.md) | 中文

返回 [DETAIL 索引](../DETAIL.md)。本文件只覆盖「仓库表、主干边界」；跨域通识（工具与 skill、数据与状态、权限与安全边界、Host 配置要求、已知限制）见索引页。

### 仓库表

当前 Workspace `feat-superagent-v2` 的仓库工作树（来源：工作区 `WORKSPACE.md` 的「仓库工作树」表，v2 形状）：

<!-- workbench-repo-table: v2 -->
| Worktree | 类型 | 真实仓库 | 分支 | 契约 tag | 目录 |
| --- | --- | --- | --- | --- | --- |
| `dsh-superagent-workbench` | dev | `.git-store` | `dev` | - | `dsh-superagent-workbench` |

- 同一真实仓库可以有多个 slot，分支与仓库名保持不变；文档统一放在工作区根的 `docs/`。
- 仓库表 v2 的列固定为 `| Worktree | 类型 | 真实仓库 | 分支 | 契约 tag | 目录 |`，表头前的 `<!-- workbench-repo-table: v2 -->` 是版本标记；新建 Workspace 的 `WORKSPACE.md` 模板直接写入这张 v2 空表（占位行）。
- `类型` 是 `dev`（可写开发仓）、`contract`（可写契约仓，产物为 PR + tag）或 `reference`（只读参考仓）。类型列缺失或空单元格按 `dev`（与旧表一致），非法类型值报清晰错误；旧四列无标记表按全 `dev` 兼容读，不需要迁移。
- 参考仓（`reference`）只读：不能分配给写 Task，也不能进入 `create_worktree` 的可写分配。
- 写入仓库表前先校验版本标记：扩展表缺少 `<!-- workbench-repo-table: v2 -->`、标记版本不符或表头被外部改动时，先警告并停止写入，不静默丢列；旧四列表第一次被写入时升级为 v2。
- 契约 tag 只表示该契约仓当前的 tag，不比较是否落后主干（见 [客户端与面板](client.md) 的「环境仓库行」）。
- 插件按仓库槽位集成与验证：`verify.repos[<slot>]` 按槽位映射命令与超时，见索引页「Host 配置要求」。
- Task 可在每个仓库建一棵任务工作树（见 [任务与工作流](tasks.md)）；集成与清理见 [验证与集成](verify.md)。

### 主干边界

- 主干按仓库 remote HEAD 记录判定；保留字 `main` / `master` 永远是主干。
- 插件可以 push 已分配的任务分支、可以创建 PR（目标可为任意分支），但任何动作都不得让主干前进：不得把任何仓库的分支合并到主干。
- 主干合并、最终 PR 与发布始终由人决定；在主干上打 tag 不算推进主干内容。
- 集成只做需求 Worktree 的本地非 fast-forward merge，不 rebase、不 cherry-pick、不强制覆盖、不切换分支；不 git push、不创建 PR、不合并主干（见 [验证与集成](verify.md)）。
- `dsh-superagent-workbench` 的 `main` 是保护分支：任何改动（含文档排版）都必须新开 `feat/*` 或 `fix/*` 分支并走 PR；严禁直接 push 到 `main`（工作区 `AGENTS.md` 的约定）。
- 上述边界若有变化，只改本文件与对应英文版，不改代码。
