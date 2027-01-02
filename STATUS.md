# 版本、决策与下一步

2027-01-02 更新：#57 已合并主线，desk 为唯一门店 UI 基线。先看这张表，再看[实际分支](https://github.com/datongcfl/pms-saas/branches)和[在审 PR](https://github.com/datongcfl/pms-saas/pulls)。**试用者保持原入口。主线合并未获更新试用版、部署或对客营业授权。**

| 对象 | 可核对的依据 | 怎么用 |
|---|---|---|
| 已合并主线 | [dd3628a](https://github.com/datongcfl/pms-saas/commit/dd3628a95d3190e53fdfb3c48e910bf4bb0d0f56) · [#57 验收](docs/acceptance-index.md#desk-001-sealed)（含 [S05](docs/acceptance-index.md#s05-sealed)） · 数据库 0030 · `0.1.0-dev` | 判断当前后台能力、desk 默认入口与依赖。主线 [Cloud C01 53266923575](https://github.com/datongcfl/pms-saas/actions/runs/53266923575) 29/29、CodeQL [53266922544](https://github.com/datongcfl/pms-saas/actions/runs/53266922544) 通过 |
| 试用参照 | [trial-001-clean](https://github.com/datongcfl/pms-saas/tree/trial-001-clean) · `e7f9da9` · 0030 | 公开清理版，不含本机数据。只读参照。试用机的实际安装与数据另行保留，不能用标签替代本机备份 |
| 正式交付 | [Releases](https://github.com/datongcfl/pms-saas/releases) | 核对时没有正式发行版。包版本表示开发阶段，产品规划 V1.1 和数据库编号分别管理 |

## 当前决策

| 已确定的事项 | 影响及边界 |
|---|---|
| 只保留一条门店 UI 发展路线 | [desk](apps/web/desk) 为今后的门店入口。保留房卡、日历和原单办理路径，按岗位任务增减。[工作台方案](docs/final-001-design.md)中尚未实现的交互仍是目标，依实际试用修订。原型和 [B10 历史布局](docs/B10-workbench-ui.md)仅供回归追踪 |
| 业务以最新明确裁定为准 | [2B 任务原文](docs/2B-approved-task-order.md)已裁定免押、早退、超住补锁和联房分摊，覆盖早期 C08 待决表述。逐笔追溯与金额守恒继续执行。详见[业务规则和权限](docs/product-map.md) |
| 一个主线，多个短期任务 | `main`（`dd3628a`）已合入 desk。新增短期任务从已核对的主线拆分。每份合并申请标记前端入口、后端依赖和数据库版本。冻结版只通过单独授权更新 |
| 验收与发布分开 | 合并只说明代码进入主线。必须区分开发自测、托管检查、独立复审、整版验收、批准更新试用版和对客放行，证据不跨版本继承 |

## 在审工作和集成风险

- [#57 · 门店工作台 001](https://github.com/datongcfl/pms-saas/pull/57) **已合并**（候选 `8ba169d` → 合并 `dd3628a`，主线 CI [53266923575](https://github.com/datongcfl/pms-saas/actions/runs/53266923575) 29/29 通过、CodeQL [53266922544](https://github.com/datongcfl/pms-saas/actions/runs/53266922544) 通过）。保留历史记录：独立复审在 `365a3f1` 发现已有员工无法领取邀请、浏览器无法保存换班状态时静默恢复的问题；[首轮](https://github.com/datongcfl/pms-saas/actions/runs/52636574862) 为 25/29，两平台工作台用例通过、发票更正均超时、Windows B01 首次连接失败，汇总正确阻断；后续补身份回归，并单独复用 [#55 的发票更正保焦和回归测试](https://github.com/datongcfl/pms-saas/pull/55#issuecomment-8111443572)，未引入 S06 或 0031。Windows 初始连接失败原因仍待定位。
- [#55 · S06](https://github.com/datongcfl/pms-saas/pull/55) 是草稿，核对时为 `17922307`。首次 28/30，重跑后 [30/30](https://github.com/datongcfl/pms-saas/actions/runs/52066261583)。Windows B01/B02 初始失败原因未关闭。其演练使用 `dist/web`。现需基于 `dd3628a` rebase 解决冲突并用实际 `desk` 构建复验。合入前须协调 0031、API、Worker、维护状态与桌面只读提示，验证目标店停写、其他店可写、旧回执可查。保留原测试，另用实际 desk 构建复验。[代码扫描汇总](https://github.com/datongcfl/pms-saas/runs/160990730389)尚未通过（含 1 项高危告警），须单独修复复核。接入后必须保留 `linux-s06` 和 `windows-s06`，并纳入 `linux` 汇总。
- [#56 · 另一布局](https://github.com/datongcfl/pms-saas/pull/56) **已关闭**（[关闭说明](https://github.com/datongcfl/pms-saas/pull/56#issuecomment-8302318654)，核对时为 `baffbcb`，按 desk 单一 UI 路线关闭，保留历史分支 `ui/align-pms1-workbench`）。必须保留人工开票标记的业务边界、开票历史截断、多店报表授权范围及 S04/S05 安全说明（不迁入其文案删减）。仅 `staff-panel.tsx` 行卡片排版留作日后可选参考。不得仅凭旧截图或旧评审意见合入。
- [5 项依赖更新](https://github.com/datongcfl/pms-saas/pulls?q=is%3Apr+is%3Aopen+author%3Aapp%2Fdependabot) 分开处理。先核对依赖告警、锁文件和 Node 24 兼容性，保留双入口构建与旧库升级回归。PR 数量不代表漏洞数量或严重程度。
- 创建 #57 前分支核对时共 42 个。1 个主线、32 个已被主线包含的历史分支、2 个试用和开发引用、7 个在审分支。历史引用先归为只读查证范围，未删除。按[分支核查办法](docs/delivery.md#分支与回退)重算，不能用名称或存在时间判定可删。

## 已合入的门店 001 验证与保留风险

#57 已以 [dd3628a](https://github.com/datongcfl/pms-saas/commit/dd3628a95d3190e53fdfb3c48e910bf4bb0d0f56) 合并（原开发验证基于 `8f70de2`–`8ba169d`，仅用临时合成记录，数据库仍为 `0030`）。完整合并与主线 CI 证据见[验收索引](docs/acceptance-index.md#desk-001-sealed)。

| 工作 | 已核对的结果 | 仍须关注 |
|---|---|---|
| [库存](tests/desk/inventory.test.mjs) | 钟点房只剩次日清扫缓冲时，前台可看到截止时间，客房只收到匿名占用。覆盖长缓冲、整段无同房、错日入住与到期释放 | 房态每日窗口与多日窗口都要复验，保留长时段查询的性能观测 |
| [逐晚核价](tests/desk/pricing.test.mjs) | 两晚价格互换、价源版本变化、查房时段不符，以及另一进程已经夜审，均不能据旧条件建单。原操作重放不重复写账 | 新桌面需与新版 API 一起使用。旧客户端没有逐晚版本保护 |
| [查单与待退](tests/desk/lookup.test.mjs) | 搜索房号、订单号和渠道单号。验证 10,000 笔取消记录分 200 页无重漏，100 笔在住加 1 笔已结待退可查全。明细与总数矛盾提示重查 | 翻页时有新写入会改变结果范围，交班以最新预览和账本为准 |
| [连续营业](tests/desk/operations.test.mjs) | 两客户三店各两晚，清扫后接下一客。单房实收 246 元、退 5 元、净收 241 元，交班差额 0。三间联房净收 723 元，主付先退后其余两房仍可合并办理，第二笔清扫写入失败时整批回滚。`8ba169d` 已补齐 desk 80mm/58mm/A4 实际 PDF 跨页与隔离验证 | 真机打印、实体热敏出纸、现场网况、跨店合计指标与长时间试用仍需专项验收 |

### 房卡复审与容量风险

- [原候选 fa3a4fd](https://github.com/datongcfl/pms-saas/commit/fa3a4fd92c036eb9c88367de4c93984de9915297) 的[托管测试](https://github.com/datongcfl/pms-saas/actions/runs/52849889640)通过，但没有断言首页逾期金额。复现时，原合同还差 56 元的房卡少显示了第三晚，原合同已付清的房卡没有显示差额。补测[三种付款方式](tests/desk/operations.test.mjs)和[概览边界](tests/desk/lookup.test.mjs)，逐房核对房卡、未结明细和退房预览。检查结果按提交分别记录在 [#57](https://github.com/datongcfl/pms-saas/pull/57)。
- 客房岗当前页面读取 1 天。额外抽测 30 天接口时，100 间房、1 万笔历史、29 个不同的跨日缓冲结束日，在 30 会话混合读取下，两轮各 5 个长窗口请求均因单条查询超时而失败。保留原限时，在同一只读快照内每批最多核对 7 个日期。重跑两轮共 10 个长窗口请求全部完成，耗时 2.11 至 2.67 秒，仍需[完整容量验收](docs/final-001-design.md)。没有新增迁移，客房岗仍只接收匿名占用。

### 交付前检查

1. 在同一候选核对托管检查、独立复审结论、保护规则与主线变动。保留首轮失败和复跑记录。验收索引在实际合并后按合并提交更新。
2. 按[整版验收清单](docs/final-001-design.md)补齐未覆盖项目。未授权切换试用版。原试用入口、数据、版本引用和待查操作号继续保留。
3. 真实试点前核对隔离、容量、单店恢复、退出、故障回退、最小授权和实机结果。迁移及外部服务另行授权。

### 下一步

1. `#55`（S06 / `0031`）基于 `dd3628a` rebase、解决冲突并修复 CodeQL 高危告警 [160990730389](https://github.com/datongcfl/pms-saas/runs/160990730389)，用实际 `desk` 构建完成复验并确保 `linux-s06` / `windows-s06` 纳入 `linux` 汇总。
2. 5 项 Dependabot 依赖升级分批核对锁文件、安全告警与 Node 24 兼容性，保留双入口构建与旧库升级回归。
