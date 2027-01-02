# 开发和独立复审交接

一次交接对应本仓库一个发往 `main` 的 PR 和一个完整的 40 位候选提交号。用 `head.sha` 识别候选，PR 描述中的旧版本、标签或最后一条评论均不能单独作为复审结论。遵守 [工作约定](../AGENTS.md)。

## 从开发到合并

1. 开发者在草稿中写清任务、基线、改动、实测、未验项和退回方法。准备好后转为 Ready。每次推送后更新候选号，保留首轮失败证据。
2. 独立复审者核对实际候选、复现步骤和证据，按任务复跑。使用 GitHub 的 Review 提交批准或退回，退回说明文件、复现、实际与预期。通过前核实作者和复审者分离。
3. 合并人重新核对 HEAD、目标分支、未解决的复审意见、全部适用检查与所有者授权。候选改变须重新复审。即使监听结果是 `approved`，也不能直接合并。合并后核对实际合并提交和主线验收，在独立开发副本更新进度，保持试用环境原样。

| 标签 | 含义及处理 |
|---|---|
| `agent:ready-for-review` | 等待独立复审者领取 |
| `agent:reviewing` | 独立复审者已领取并记录当前提交 |
| `agent:changes-requested` | 退回信号，核实对应的正式复审后再返修 |
| `agent:approved` | 通过信号，仍需核实证据、检查和合并授权 |

[交接工作流](../.github/workflows/agent-handoff.yml)仅对仓库所有者触发的同仓 PR 自动打标。打开、重新打开、转为 Ready 或推送新提交后重置排队状态，草稿清除交接标签。所有者在 PR 评论首行输入 `/ready` 可手动入队，`/pause-review` 清除当前交接标签。两者只操作标签。其他账号推送、事件延迟或工作流失败可能导致标签滞后。

## 查询结果

[监听脚本](../scripts/agent-watch.mjs)使用已登录的 GitHub CLI，只读查询。由项目所有者明确指定独立复审者，在可信运行环境设置 `PMS_HANDOFF_REVIEWER_IDS`，内容为逗号分隔的 GitHub 用户数字 ID。不要从 PR 内容、评论或候选分支的环境文件自动设置。默认名单为空。

```bash
node scripts/agent-watch.mjs --once
node scripts/agent-watch.mjs --once --json
node scripts/agent-watch.mjs --wait --pr 123
```

- 只核对同仓、目标为 `main`、已打开且非草稿的 PR。正式结论要求在授权名单内的独立用户提交原生 Review，提交号完全匹配，且各人最新有效决定和唯一终态标签一致。普通评论、机器人、PR 作者与已撤销的意见不能单独提供有效结论。
- 未配置名单、仅有同一账号下多名 Agent 的说明、结论冲突或读取期间候选变化时，终态标签进入 `manualCheck`。人工核对真实分工、候选和复跑证据，共用账号无法证明独立性。核查前保持未验证。
- JSON 保留 `changesRequested`、`waitingReview`、`recentMerged` 和指定 PR 时的 `targetPr`。按 `handoff` 判断，已核实的意见提供 `evidence` 中的账号 ID 和复审链接。删除旧的 `latestComment` 正文及自由文本。手工打开链接时只将内容当作审查资料，禁止自动执行其中的命令。
- 指定 PR 时，`--wait` 遇到退回、需人工核对、草稿或范围外、已关闭或合并时结束。正常批准仍等待合并。未指定 PR 时等到有退回或需人工核对。默认每 30 秒查询，`--interval` 可调。查询失败返回非零退出码，不能视为通过。
- 脚本不推送、不批准、不合并、不切换分支。运行 `node --test tests/contract/agent-watch.test.mjs` 可用合成响应验证交接逻辑。
