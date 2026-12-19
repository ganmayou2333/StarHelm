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

目标为 `main` 的 PR（含 Draft）会触发 **PR CI** 工作流（`.github/workflows/pr-ci.yml`），在 Windows 和 Linux 上执行根目录与 web 的构建、类型检查，以及 `hub-static` 和 `hub-session-api` 两组定向回归。它只是基础构建检查，不替代上表的专项验证，也不运行真实 Agent 调用。

## 更新 Issue 与 PR

接手、更新或关闭 Issue 按 [Issue 行动准则](docs/principles.md#6-issue-用来跟踪验收不只记录进度)执行。在 PR 中关联对应 Issue，说明改动范围、验证结果及未解决的风险。

## 远端审计检查

审阅者核对 PR 的基线与当前提交后，在同一个 PR 的评论区按以下格式留档。`审计提交` 填完整的 40 位 head SHA。证据可以填写验证结果、复现命令或证据链接，细节可以接着写在评论下面。

```text
## 审计记录
审计提交：<PR 当前完整 head SHA>
结论：通过
证据：<验证结果、复现命令或证据链接>
```

有待修项时把结论写为 `待修复`，并列出验收条件。自动审计 Bot 使用当前 SHA 上由有代码写权限的用户发布的最后一条匹配评论。`通过` 且有证据时，将 `starhelm/remote-audit` 标为通过；`待修复` 标为失败；缺记录或字段不全时保持待审。推送新提交后须提交对应新 SHA 的审计记录。这个检查核对记录与提交的一致性，证据是否充分由审阅者判断。

工作流进入默认分支后，可在 Actions 的 **Remote audit** 页面输入 PR 编号补跑已有 PR。确认远端检查能正常写入后，仓库管理员可在目标分支的规则中把 `starhelm/remote-audit` 设为必需检查。没有 PR 的 Issue 审计记录仍按[行动准则](docs/principles.md#7-所有审计在远端仓库进行)处理。
