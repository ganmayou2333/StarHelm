# StarHelm 仓库指引

1. **开工**：确认当前分支、worktree 和未提交改动。只修改任务范围内的文件；保留其他工作区和已有改动。编写新功能或组件前，先按[行动准则](docs/principles.md)在 GitHub 查找可复用的开源实现。
2. **判断边界**：改审批、隔离、检查、证据或恢复前，读[行动准则](docs/principles.md)。写任务状态和责任边界时，采用[术语表](GLOSSARY.md)中的名称。
3. **验证**：按[贡献与验收](CONTRIBUTING.md)选择测试。纯文档改动检查链接和 `git diff --check`；涉及 Windows 原生行为时，区分普通测试与原生专项。
4. **交付**：报告具体改动、通过的验证、跳过项和未解决风险。把推送、合入、关闭 Issue 和生产放行视为不同操作，按用户授权分别执行。
5. **Issue**：接手、更新或关闭前，读 [Issue 行动准则](docs/principles.md#6-issue-用来跟踪验收不只记录进度)。
6. **审计**：以 GitHub 远端 PR、分支或提交为准，按[行动准则](docs/principles.md#7-所有审计在远端仓库进行)留档。PR 审计按[贡献与验收](CONTRIBUTING.md#远端审计检查)中的格式提交。
7. **子 Agent**：只有 mcode 可以调用子 Agent。Codex、Claude 和其他执行方自行完成核对、审计和回执，不得通过其他工具间接委派给子 Agent。
8. **交付回执**：核对 GitHub 证据后，按[任务收尾规则](docs/principles.md#8-任务收尾按实际贡献汇总)归类参与方，由 Lead 校对并简报。
9. **Codex 职责**：只负责 GitHub PR 审核与 Lead 协调。发现问题，在 PR 留下审计意见并派给对应执行方。除非用户明确授权本次具体操作，否则 Codex 不得修改仓库内容、提交或推送改动、变更 PR 状态、合入或关闭 Issue。详见 [Codex 职责和修改授权](docs/principles.md#9-codex-职责和修改授权)。
