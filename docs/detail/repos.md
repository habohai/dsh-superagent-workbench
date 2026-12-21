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

### 接入仓库（批量）

- 入口：绑定 Workspace 的领域主责在面板右侧栏的「仓库工作树」区（按 开发仓库 / 契约仓库 / 参考仓库 分组）点「接入仓库」，这是唯一入口（不在 Workspace 卡片里）；表单可加多行，每行填 `类型`（`dev` / `contract` / `reference`；下拉用本地化的 开发仓库 / 契约仓库 / 参考仓库 标签加作用说明）、`URL 或本地路径`、`分支`、`slot`，一次提交。Agent 工具 `superagent_workspace` 的 `add-repositories` action 接受同样的 `repositories` 数组；面板走 `superagent-workspace` 命令的 `add-repositories` action。
- 每个来源被克隆为 Workspace 根目录下的 `<slot>` 目录（`git clone`，目录里是 `.git`），并追加一行到 `WORKSPACE.md` 的仓库表：`真实仓库` 记来源（URL 原样或本地路径），`分支` 记检出分支，`目录` 等于 slot；三类仓库统一如此。
- `分支` 省略时使用来源的默认分支；`slot` 省略时取仓库名（URL 或路径最后一段、去掉尾部 `.git`），与表内或本次批量已有 slot 重名时依次追加 `-2`、`-3`…；手填 slot 必须是一个安全路径段且不能已存在（冲突直接报错，不自动改名）。
- 来源是 URL 或本地路径：本地路径相对 Workspace 根解析（也可写绝对路径），直接用 `git clone` 建目录；URL 原样交给 `git clone`。凭据沿用本机 git（SSH key / 已配置的 https），插件不读也不存 token。
- 整体回滚：先校验所有行（类型、slot、分支名、路径）再开始克隆；克隆按提交顺序执行；任一行失败时，本次已克隆出的目录全部删除，`WORKSPACE.md` 保持原样不写。只有全部克隆成功才原子写入仓库表（临时文件 + rename）；写入前发现 `WORKSPACE.md` 被外部改动则取消并回滚。失败使用 `repository-add-invalid`（请求无效）、`repository-add-conflict`（slot 或表冲突）或 `repository-add-failed`（拉取/写入失败）错误码。
- 旧四列无标记表照常读为全 `dev`，第一次批量接入会按 v2 表重写（加标记与类型 / 契约 tag 列）；外部改过或缺标记的扩展表仍由写保护拒绝。

### 入口形态判别（新建 / 复用 / 迁移 / 拒绝）

- 入口统一由 Host 判别一个路径的形态：Agent 工具 `superagent_workspace` 的 `detect` action 与面板命令 `superagent-workspace` 的 `detect` action 调同一份实现（`detectWorkspaceEntryShape`），Client 不另写判据。判别只读磁盘事实，不创建目录、不写任何文件；路径不存在也按「空」返回，不会顺手建目录。
- 判别顺序固定，先命中先返回；结果带 `shape`、`suggestedAction`、命中的 v1 `traits` 与可读理由：
  1. 不存在或空目录 → `empty`，建议 `create`（新建）；
  2. `WORKSPACE.md` 含 `<!-- workbench-repo-table: v2 -->` → `v2`，建议 `reuse`（复用，不重建）；
  3. 命中任一 v1 特征 → `v1`，建议 `migrate`（只允许迁移）：`WORKSPACE.md` 是无标记四列表、存在 `.dsh-workspace.json`、`WORKSPACE.md` 含「参考仓库」表、存在 `refs/` 目录；
  4. 其余（如只有 `.git` 而没有 `WORKSPACE.md`）→ `other`，建议 `reject`（拒绝并说明不是 ws 目录）。
- `import` 只接受可复用的 Workspace：命中 `v1` 时一律拒绝并给出可读理由（旧 workbench 目录只允许迁移：原地接管会把契约仓读成 `dev`、丢失参考仓），拒绝发生在任何写入之前，旧目录字节不变；`empty` 走 `create`，`v1` 走 `migrate`（见下节），`other` 不是 Workspace 目录。

### 领域主责绑定（新建 / 复用 / 迁移后）

- 三条入口动作完成后都由 Host 统一解析该 Workspace 的领域主责，**发起动作的会话永不被写入 `planningSessionId`、cwd 不变**：`create`、`import`（复用）、`migrate` 的 `confirmed: true` 落地都会在同一个 `resolveDomainLead` 实现里完成绑定，面板与 Agent 工具共用，Client 不自行改绑定。
- 没有领域主责（`planningSessionId` 为空，或它指向的会话已不存在、`ctx.agents.get` 取不到）→ Host 新建一个领域主责会话（`ctx.sessionController.create({ workspaceId })`）、写入绑定、`notifyBound`，并给该会话排队一条接手提示：说明这是新建 / 复用 / 迁移来的 Workspace，以及仓库表与契约 tag 现状（新建且尚无仓库时写明；初始化可用的 Workspace 另外提示调用 `superagent_init` 的 `prepare` 选择初始化范围）。
- 已有存活领域主责 → 动作返回「复用 / 新立」选择点（结果里的 `binding.status` 为 `choice-required`、带现有 `planningSessionId` 与 `choices: ["reuse", "new"]`），此时不改任何绑定；调用方带上用户的选择重新调用该动作：`binding: "reuse"` 沿用现有会话（`status: "reused"`），`binding: "new"` 新建并绑定一个会话（`status: "rebound"`，`previousPlanningSessionId` 给出旧会话）。旧会话只是从记录里解绑、降为普通会话，**历史保留可读**，Workspace 数据不删除。
- `planningSessionId` 指向的会话已不存在时按「没有领域主责」处理：新建会话并覆盖旧值，不把已失效的 id 当作可复用对象。
- `create` / `import` / `migrate` 新增可选参数 `binding`（取值 `reuse` / `new`），只用来回答上述选择点；`migrate` 的预览形态不解析绑定，落地形态才解析。`enter` / 面板的 Take over 仍是显式绑定动作，由调用者把自己绑上；解绑与 1:1 约束见 tasks 域文档。

### 从旧 workbench 目录迁移识别（只读预览）

- 入口：`superagent_workspace` 的 `migrate` action（面板走 `superagent-workspace` 命令的 `migrate` action，字段相同）：`path` 指旧 workbench 目录（如 `/Users/habo.hai/zdtc/code/ai-platform/feat-llm-evaluation-v2`），`target` 指将建的新 Workspace 路径（预览里可选，仅回显、不会创建；落地时必填），`title` 默认沿用旧目录名。返回「新 Workspace（路径 / 标题）+ 每个仓库行（类型 / 来源 / 分支 / slot）+ 五级识别结果 + 警告」，给了 `target` 时另带 `approvalToken`。面板命令还接受落地形态的 `confirmed` / `approvalToken`（见下节）；不带 `confirmed` 时命令只预览并拒绝单独出现的 `approvalToken`。
- 只读保证：识别阶段只 `stat` 目录、读文本文件（`WORKSPACE.md`、`.dsh-workspace.json`，以及 `.git` 的 gitfile 与 `HEAD`），不建目录、不 clone、不写仓库表、不跑 git 命令，也不原地升级旧目录；解析前后旧目录字节不变。预览本身不落地：人确认仓库行与新 Workspace 路径后，才用带 `confirmed: true` 与 `approvalToken` 的 `migrate` 落地（见下节「迁移落地」）。
- 识别优先级（冲突时前者胜）：① `WORKSPACE.md` 带 `<!-- workbench-repo-table: v2 -->` 标记的 `类型` 列；② `.dsh-workspace.json`（`refs[]` 每项 = `reference`，含 `slot` / `source` / `branch` / `ref`；`repos{<slot>}.kind` = 该 slot 的类型；`repos{<slot>}.integrationBranch` 只是**分支兜底**，不参与类型判定）；③ 旧 `WORKSPACE.md` 的「参考仓库（只读）」表（表内 slot = `reference`）；④ `refs/` 下的 git 仓库 = `reference`；⑤ 其余工作区根目录下的 git worktree / clone = `dev`。完全没有元数据时按第 ⑤ 条兜底，把根目录 git 仓库逐行列出。
- 来源反解（每个 slot）：`refs[].source` / `repos{}.source` → 该 slot 的 `.git` 是 gitfile 时从 `gitdir:` 反解真实仓库（`<repo>/.git/worktrees/<name>` 与 `<repo>/.git` 都还原为 `<repo>`）→ 旧表 `真实仓库` 列。
- **分支只解析一次，预览 / `git clone --branch` / `WORKSPACE.md` 共用这一个结果。** 每个 slot 的解析顺序固定为：旧目录该 worktree 的 `HEAD`（`git` 当时的当前分支，迁移沿用旧 worktree 的分支）→ `refs[].branch` / `repos{}.branch` → 旧 v2 表 `分支` → 旧「参考仓库（只读）」表分支 → `repos{}.integrationBranch`（仅当前面都没有时兜底）。行里的 `branchSource` 记录来源（`worktree` / `metadata-branch` / `v2-table` / `legacy-table` / `integration-branch`）。
- **不把 `integrationBranch` 混进物理分支列。** 物理分支存在时即使 `integrationBranch` 与它不同也不采用，预览会警告该 `integrationBranch` 未被采用；只有真的回退到 `integrationBranch` 时，行才带 `branchSource: "integration-branch"`，预览行写明「integration branch: will check out integration branch `<dev>`」，面板分支列也显示「（集成分支，将以此分支检出）」。一个来源都解析不到时 `branch` 为空并警告；落地直接拒绝该行，**不会静默回落到远端默认分支**。
- 目录与 slot：新 Workspace 统一平铺在根目录并去掉 `.git` 后缀（`refs/taichu-model-service.git` → `taichu-model-service`）；三类仓库靠新表 `类型` 列区分。契约仓的 `契约 tag` 在预览里为 `-`（未知），迁移后由人用 `superagent_contract_tag` 的 `set` 补。
- 每个仓库行带 `slot` / `type` / `source` / `branch` / `branchSource` / `directory` / `contractTag` / `priority` / `recognizedBy`（决定该行类型的识别来源），参考仓另带 `ref`；`branch` 就是该行唯一的检出分支，`branchSource` 说明它从哪个字段解析而来（空分支时没有 `branchSource`）。`recognitions` 逐级给出五个来源是否存在（`present`）与本级候选数；警告覆盖：目标路径已存在或在旧目录内、元数据不是合法 JSON、表里有行但磁盘上没有对应 git 目录、类型值非法等。
- 现实样例 `feat-llm-evaluation-v2`：`taichu-infra-api` → `contract`（② `repos{}.kind`）、`taichu-model-service` → `reference`（② `refs[]`，slot 去 `.git`）、`taichu-studio` / `taichu-web` / `taichuyun-web` → `dev`（⑤ 根目录 git worktree）；每行带 source 与旧目录当时的分支。

### 迁移落地（确认后建新 Workspace）

- 入口是同一个 `migrate` action 的落地形态：人看过预览并确认仓库行与新 Workspace 路径后，调用 `superagent_workspace` 的 `migrate` 并带 `confirmed: true` 与预览返回的 `approvalToken`；`target` 此时必填，`title` 仍默认沿用旧目录名。面板走同一个 `migrate` action：`superagent-workspace` 命令在 `confirmed: true` 时转调同一个 `migrateApply`，不带确认时仍只做只读预览。面板的「确认迁移」按钮只在预览成功后出现，`target` / `title` 改动会作废已存的 token 并禁用按钮，落地结果（新 Workspace 与 Host 解析的领域主责）回到面板显示；面板不发送 `planningSessionId`。
- `approvalToken` 是内容绑定的确认凭据：覆盖旧目录规范路径、`target`、`title` 与每一行的 `slot` / `类型` / `source` / `分支` / `目录`。`confirmed` 缺省、token 缺失、或预览已变化（旧目录或目标或行不同）时以 `invalid-request` 拒绝，错误里提示重新预览，且不写任何字节。Host 在落地时重新识别旧目录，落地的永远是当下这一份行，不会采用调用方回传的旧行。
- 新 Workspace 沿用 `create` 的既有语义：`target` 必须不存在或为空目录（非空以 `workspace-exists` 拒绝，路径是文件以 `invalid-path` 拒绝）、标题须在已知 Workspace 中唯一（`workspace-title-duplicate`）、且必须位于旧目录之外（落在旧目录内以 `invalid-request` 拒绝，旧目录因此保持只读）。命中任一校验时还没有任何写入。
- 校验通过后先建目录并写最小布局（`AGENTS.md`、`GLOSSARY.md`、`docs/`，以及带 v2 标记的空仓库表），再复用「接入仓库（批量）」的同一实现按识别结果逐行 `git clone` 到新 Workspace 根目录的 `<slot>`：类型沿用识别的 `dev` / `contract` / `reference`，分支就是预览里解析出的那一个 `branch`（`migrationRepositoryRequests` 不再读第二遍元数据），`契约 tag` 记为 `-`。因此同样继承批量接入的全部校验（slot 安全、表冲突、分支存在性）与「任一行失败整体回滚」。
- **克隆后断言 HEAD。** 每行 `git clone --branch <branch>` 完成后立即用 `git rev-parse --abbrev-ref HEAD` 断言它等于请求分支；不等（典型如 `--branch` 指向 tag，clone 会得到 detached HEAD）就以 `repository-add-branch-mismatch` 报错并整体回滚——已拉取的 worktree 全部删除、`WORKSPACE.md` 不写、迁移时连新建的 Workspace 一并移除。
- **写表前再校验一次。** 在 `rewriteRepositoryTable` 之前，逐个 slot 再读一次实际 `HEAD`，与即将写入的分支比对；不一致就拒绝写表并报同样可读的原因（`repository-add-branch-mismatch`），绝不留下「表说 A、实物在 B」。迁移落地还要求每行都有解析出的分支：空分支直接以 `invalid-request` 拒绝（`migration-branch-unresolved`），不回落到默认分支。
- 失败回滚：已克隆出的目录全部删除、仓库表不写；随后连新建的 Workspace 一起移除（若 `target` 原本是空目录，则清回空目录），插件记录、DSH 项目登记与会话绑定都不落地。发起迁移的会话从未切换工作目录，因此无需还原。错误可读并指明哪一行（`Migration row <n> ("<slot>") failed: …`，如 `repository-add-failed` 的 `could not be fetched`、`repository-add-branch-mismatch` 的 HEAD 不等于请求分支），并说明旧 workbench 目录未被修改。
- 成功：新 Workspace 已登记（`origin` 为 `created`、`initEligible` 为 false），并由 Host 新建并绑定一个领域主责会话——发起迁移的会话不绑定、cwd 不变，新领域主责收到接手提示（见「领域主责绑定」）。仓库表是 v2 且每行 `类型` / `分支` 正确、`契约 tag` 为 `-`；契约仓的 tag 之后由人用 `superagent_contract_tag` 的 `set` 补，缺 tag 仍由 run 启动预检拦截；参考仓只读，不进入 `create_worktree` 的可写分配。旧目录（`WORKSPACE.md`、`.dsh-workspace.json`、各 worktree 状态）在预览与落地前后字节不变。

### 移除仓库

- 开发仓、契约仓、参考仓都允许移除，三类共用同一条带护栏的 Host 操作（`RepositoryRemovalOperations.remove`）。面板入口在右侧栏页签的「仓库工作树」区块（「管理仓库」→ 每行「移除」→ 二次确认），经 `superagent-workspace` 的 `remove-repository` action（`repo: <槽位>`）；Agent 工具是 `superagent_repository`（`action: "remove"`、`repo: <槽位>`）。两个入口调用同一实现，规则不会分叉。
- 引用护栏：仍有 `running` / `review` 的 Task 引用该仓库就拒绝并说明——引用来自该 Task 的 task worktree（`.scratch/<feature>/worktrees/<任务>/<slot>` 存在）或持久 run plan 给该 Task 分配了该仓库；错误里列出 Task id、执行状态与来源。worktree 与表行都保留。
- 脏护栏：需求 worktree 的 `git status --porcelain` 非空（含未跟踪文件）就拒绝并列出脏路径；不 stash、不 commit、不 reset，worktree、改动与表行都保留。
- 允许时：链接 worktree 用 `git worktree remove` 删除，独立 clone 删除目录；然后只移除 `WORKSPACE.md` 仓库表里该槽位的那一行，其它仓库、其它表行和表外文本保持不变（旧四列表按仓库表写入规则升级为 v2）。worktree 目录已经缺失时只同步表行并说明。
- 槽位不在仓库表、仓库表写守卫冲突、worktree 不是 Git worktree 或读不到 Git 状态时同样拒绝并保留现场；被拒绝的移除不会改动任何文件或表行。
- 移除成功后，面板重新读取 `repositories` 并派发 `window` 事件，让「环境」分栏的仓库行同步刷新；面板的仓库列表只在点开「管理仓库」时读取只读 `repositories` action（没有命令回退，不写会话时间线）。
### 契约 tag 校验 + need_you

- 一个需求可登记多个契约仓：`WORKSPACE.md` 仓库表的每个 `contract` 行各自在 `契约 tag` 单元格记自己的 tag（一个契约仓一个 tag）；Task Packet 的 `repos` 可引用其中若干。被引用的契约仓资源在 Task Packet 里带已校验的 `contractTag`，Task Packet markdown 的资源块写 `Contract tag: <tag>`，`contracts.md` 也列出引用到的仓库与 tag。
- tag 可人工填写，或从契约仓已有 tag 列表选择：`superagent_contract_tag` 工具的 `list` 只读列出每个 `contract` 行已记录的 tag（以及它是否存在于本地）和该契约仓本地已有的 tag 列表（`git tag --list`，不 fetch）；`set` 把选定/填写的 tag 写进该行的 `契约 tag` 单元格。写入走仓库表守卫（标记缺失/不符或表头被改时拒绝，不丢列），并在写前用 `git rev-parse --verify refs/tags/<tag>^{commit}` 校验它在契约仓本地真实存在；没有该 tag 时拒绝且不改表，错误里给出可用本地 tag。只有绑定 Workspace 的领域主责可调用；Worker、编排者与总控不可用。`set` 只登记已存在的 tag，不创建、移动或删除 tag；打 tag 走下面的 `tag` action。
- 校验只针对 `type: contract` 且被 Task Packet / run plan 引用的仓库：`dev` / `reference` 行没有契约 tag 承诺，旧四列（全 `dev`）表无需迁移。
- 两道闸门，都 fail closed（Git 读不到或 tag 不存在都按缺失处理，绝不默默当成可用）：
  - `superagent_task_packet` 校验：任何被引用的契约仓缺 tag 或记录的 tag 不存在时以 `contract-tag-missing` 拒绝，details 列出每个仓库；失败时不物化 `contracts.md`，因此不会把无效引用写进 Task Packet。
  - `superagent_run` 的 `start` 预检：在取租约、标记 grant 开始、写 run record 之前，校验本次 plan 引用到的全部契约仓；失败以 `contract-tag-missing` 拒绝，不启动 run、不派发 Worker，也不动 run record / grant。同一张 grant 在补 tag 后可直接再 `start`，不需要重新授权。
- tag 缺失时的 need_you 行：`need_you` 派生 `contract-tag-missing:<feature>`（`stage: person`、`waitsFor: blocked`、`execution: failed`），标题与 `errors` 逐条写明哪个契约仓缺哪个 tag（未记录 tag：`contract repository "<slot>" has no contract tag recorded …`；记录的 tag 不存在：`… records contract tag "<tag>", but that tag does not exist …`），并提示补齐后重试。记录写在 `orchestrator-failures.json`（`kind: contract-tag-missing`），不写票；下一次成功的 `start` 会清掉它。
- 与上方「环境仓库行」一致：只读本地 tag，不 fetch、不比较 tag 是否落后主干。

### 契约定稿：人合并后打 tag

- 入口仍是 `superagent_contract_tag`，新增 `tag` action：人工审核并合并契约 PR 后，领域主责调用 `{ action: "tag", repo: "<槽位>", tag: "<人给的名字>" }`，插件校验合并结果、在主干提交上创建 tag，并把该 tag 写进该行 `契约 tag` 单元格。
- 合并校验：先按 06 的主干判定 `readTrunkBoundary`（`refs/remotes/<remote>/HEAD` 记录的 remote HEAD 分支 + `main` / `master` 保留字），再要求 `WORKSPACE.md` 该行 `分支`（PR 的来源分支）的 tip 是某条主干 ref 的祖先（`git merge-base --is-ancestor`）。本地分支与 `refs/remotes/<remote>/<branch>` 都是候选；多个主干 ref 都含该合并时取最前进的那个提交，主干 tip 若分叉（互不为祖先）则以 `trunk-ambiguous` 拒绝、不猜。`分支` 本身是主干（`branch-is-trunk`）或本地不存在（`branch-not-found`）也拒绝。
- 默认先 `git fetch --no-tags <remote>` 刷新主干（`origin`，否则唯一远端；可用 `remote` 指定，`refresh: false` 跳过），因为人在托管平台合并后本地 remote-tracking ref 可能仍是旧的。fetch 只更新 remote-tracking ref（不改主干提交）；fetch 失败只作为提示，仍用本地 ref 校验，校验不过才拒绝。环境面板的环境仓库行仍然不 fetch。
- tag 名来自人：`tag` 必填（可手填新名字，也可从 `list` 返回的已有本地 tag 里选名字；插件从不自己起名）。创建前用 `git check-ref-format refs/tags/<tag>` 校验名字（`tag-invalid`）；已有同名 tag 指向同一个已校验的主干提交时幂等成功（`created: false`），指向别的提交时以 `tag-already-exists` 拒绝，绝不覆盖或移动已有 tag。
- 创建：`git tag -a <tag> -m ... <主干提交>`（annotated tag，只新增 `refs/tags/<tag>`），创建后用 `rev-parse refs/tags/<tag>^{commit}` 复查等于已校验提交（否则 `tag-verify-failed`）。不 merge / rebase / cherry-pick / push 分支，不改主干提交内容、不切换工作树分支，也不推 tag。
- 成功时把 tag 写进该行 `契约 tag` 单元格（走同一仓库表守卫；表冲突在创建 tag 之前就拒绝）；任一校验不过或 tag 建不出来时不写表、不留下 tag。若 tag 已创建但 `WORKSPACE.md` 写入失败，返回 `workspace-index-write-failed` 并说明可用 `set` 补记。
- 结果字段：`commit`（已校验主干提交）、`trunk`（所在主干分支）、`branch`（PR 分支）、`created`、`changed`、`tags`、`message`；fetch 失败另有 `warning`。错误码含 `merge-not-verified`、`trunk-ambiguous`、`branch-is-trunk`、`branch-not-found`、`trunk-not-found`、`tag-invalid`、`tag-already-exists`、`tag-create-failed`、`tag-verify-failed`、`merge-check-failed`，都是可读英文句子并写明没有创建 tag。

### 主干边界

- 主干按仓库 remote HEAD 记录判定（`refs/remotes/<remote>/HEAD` 指向的分支）；保留字 `main` / `master` 永远是主干。
- `superagent_git` 提供 push / PR / merge 能力：`status` 只读返回主干、已分配分支与需求分支；`push` 只 push 已分配分支（仓库表记录的需求分支，或本 Workspace 内 worktree 检出的任务分支）；`create_pr` 为已分配分支创建 PR，目标可为任意分支，包括 `main` / `master`（建 PR 本身不推进主干）；`merge` 只把中间分支合进该仓库槽位自己的 feat 分支（仓库表记录的分支）。
- 任何会让主干前进的动作——merge / rebase / cherry-pick 到主干，或直接 push 到主干——都以 `trunk-advance-forbidden` 拒绝并给出清晰错误；普通分支之间的合并仍可用。在主干上打 tag 不算推进主干内容。
- 主干合并、最终 PR 审核与发布始终由人决定。
- 集成（`integrate`）只做需求 Worktree 的本地非 fast-forward merge，不 rebase、不 cherry-pick、不强制覆盖、不切换分支；集成本身不 git push、不创建 PR、不合并主干（见 [验证与集成](verify.md)）。需求分支若是主干，集成预检同样以 `trunk-advance-forbidden` 拒绝。
- `dsh-superagent-workbench` 的 `main` 是保护分支：任何改动（含文档排版）都必须新开 `feat/*` 或 `fix/*` 分支并走 PR；严禁直接 push 到 `main`（工作区 `AGENTS.md` 的约定）。
