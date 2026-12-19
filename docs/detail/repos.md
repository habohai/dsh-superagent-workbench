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

- 主干按仓库 remote HEAD 记录判定（`refs/remotes/<remote>/HEAD` 指向的分支）；保留字 `main` / `master` 永远是主干。
- `superagent_git` 提供 push / PR / merge 能力：`status` 只读返回主干、已分配分支与需求分支；`push` 只 push 已分配分支（仓库表记录的需求分支，或本 Workspace 内 worktree 检出的任务分支）；`create_pr` 为已分配分支创建 PR，目标可为任意分支，包括 `main` / `master`（建 PR 本身不推进主干）；`merge` 只把中间分支合进该仓库槽位自己的 feat 分支（仓库表记录的分支）。
- 任何会让主干前进的动作——merge / rebase / cherry-pick 到主干，或直接 push 到主干——都以 `trunk-advance-forbidden` 拒绝并给出清晰错误；普通分支之间的合并仍可用。在主干上打 tag 不算推进主干内容。
- 主干合并、最终 PR 审核与发布始终由人决定。
- 集成（`integrate`）只做需求 Worktree 的本地非 fast-forward merge，不 rebase、不 cherry-pick、不强制覆盖、不切换分支；集成本身不 git push、不创建 PR、不合并主干（见 [验证与集成](verify.md)）。需求分支若是主干，集成预检同样以 `trunk-advance-forbidden` 拒绝。
- `dsh-superagent-workbench` 的 `main` 是保护分支：任何改动（含文档排版）都必须新开 `feat/*` 或 `fix/*` 分支并走 PR；严禁直接 push 到 `main`（工作区 `AGENTS.md` 的约定）。
