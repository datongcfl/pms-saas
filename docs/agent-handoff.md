# 开发 Agent ↔ 独立复审 Agent 自动交接机制

为减少店主在开发 Agent 与独立复审 Agent 之间来回传话，本仓库以 GitHub PR 标签作为双方共享状态机，严守 [AGENTS.md](../AGENTS.md) 全部边界（不直接改 `main`、不自审自合、复审结论绑定候选 SHA、公开仓库零外源注入）。

## 一、4 个状态标签与流转

| 标签 | 含义 | 谁来设置 |
| --- | --- | --- |
| `agent:ready-for-review` | 开发已提交且为非 Draft，等待独立复审 Agent 领单 | `.github/workflows/agent-handoff.yml` 自动打标（开发零额外操作） |
| `agent:reviewing` | 独立复审 Agent 已领单，正在对当前 `headRefOid` 执行审计与实测 | 独立复审 Agent |
| `agent:changes-requested` | 独立复审退回，退回意见已发布到 PR 评论区，等待开发修复 | 独立复审 Agent |
| `agent:approved` | 独立复审通过（等待托管 CI 绿灯或合入；CI 全绿后按店主授权直接合并） | 独立复审 Agent |

### 自动流转规则（对开发 Agent 零摩擦）
1. **开发 Agent 照常开发**：开 Draft PR 时不触发复审；自测完成把 PR 转为 Ready，或修复后向非 Draft PR 推新提交时，`.github/workflows/agent-handoff.yml` 自动清理旧标签并打上 `agent:ready-for-review`。
2. **旧结论自动失效**：一旦 PR 上推送了新 commit（`synchronize`），工作流自动撤掉旧的 `agent:approved` / `agent:changes-requested` / `agent:reviewing`，确保旧通过结论绝不被继承。
3. **店主手工指令（可选）**：仅仓库所有者（`datongcfl`）可在 PR 评论首行发 `/ready` 强制入队（例如对 Dependabot PR），或发 `/pause-review` 暂停自动复审。

## 二、开发 Agent 如何自动接收结果

仓库提供零依赖监听脚本 [`scripts/agent-watch.mjs`](../scripts/agent-watch.mjs)（复用已登录的 `gh` CLI）：

```bash
# 1. 提交并把 PR 转为 Ready 后，自动阻塞等待该 PR 被退回或合并（默认每 30 秒轮询）
node scripts/agent-watch.mjs --wait --pr <PR号>

# 2. 单次查询：列出所有待修复（agent:changes-requested）PR 及最新复审正文、以及最新已合并的 main 提交
node scripts/agent-watch.mjs --once

# 3. 供自动化循环/工具解析的 JSON 输出
node scripts/agent-watch.mjs --once --json
```

- 当输出显示 `agent:changes-requested` 时，开发 Agent 直接读取打印的复审意见正文进行修复并 `git push`（推送后工作流自动切回 `agent:ready-for-review`）。
- 当输出显示 `MERGED` 时，开发 Agent 执行 `git checkout main && git pull --ff-only origin main`，即可立即基于最新 `main` 开下一张任务卡。

## 三、公开仓库安全护栏
- 工作流仅赋予 `pull-requests: write` 与 `issues: write`，**不 `checkout` 任何代码**、不运行外部脚本。
- 仅响应同仓内部分支且操作者为 `datongcfl` 的事件，陌生人评论与外源 Fork PR 均被忽略。
- 工作流本身绝不执行合并；合并仅由独立复审 Agent 在 SHA 绑定实测通过且 `Protect main` 必过检查全绿后执行（且不自审自合自身提交的 PR）。
