# dsh-superagent-workbench

`dsh-feature-workbench` 的完整继任者。

- 领域：Workspace 是需求的资源事实层；主控编排；Worker 是一次临时执行。
- 插件契约：从第一天遵循 DeepSeek Harness 官方插件方式（Context、`defineTool`、Config/Schemastery、`engines.dsh`、真实 Host 契约测试）。
- 旧插件：`dsh-feature-workbench` 保持稳定，只修 bug；不在运行时依赖它。

需求、spec 与决策记录存放在这个插件的需求 Workspace 中，不放在本仓库。
