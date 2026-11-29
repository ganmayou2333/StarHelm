# 贡献与验收

## 开工与集成

1. 运行 `git status --short --branch` 和 `git worktree list`，记录目标分支和已有改动。多工作区集成时，先列出要纳入的提交和未提交文件，避免带上本地记录、临时产物或凭据。
2. 在独立分支或 worktree 上修改。解决冲突时，保留每条路径的验收条件；不要仅为通过合并而删除保护逻辑或回归测试。
3. 提交前检查 `git diff --check`，并核对暂存区只包含本次交付。测试用临时仓库和数据目录，不用日常开发仓库当夹具。

## 如何选验证

| 变更范围 | 验证 |
| --- | --- |
| 仅文档 | 检查 Markdown 相对链接与标题锚点；运行 `git diff --check`。 |
| TypeScript 核心、CLI 或状态机 | `npm ci` 后运行 `npm test`；行为变化补回归用例。 |
| Windows 隔离、启动或退出恢复 | 运行常规测试，再按[固定 Job 夹具说明](experiments/windows-isolation/README.md)复跑受影响的原生夹具；涉及可信启动器时，另按[启动器说明](src/windows-launcher/README.md)构建并验证对应行为。 |

常规测试会跳过未配置的原生专项。交付时分别报告各套测试的通过、失败与跳过数；没有运行的路径标为未验证。

## 更新 Issue 与 PR

接手、更新或关闭 Issue 按 [Issue 行动准则](docs/principles.md#6-issue-用来跟踪验收不只记录进度)执行。在 PR 中关联对应 Issue，说明改动范围、验证结果及未解决的风险。
