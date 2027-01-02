# 版本、决策与下一步

2027-01-01 更新：#57 已合并，desk 为唯一门店 UI 基线。先看这张表，再看[实际分支](https://github.com/datongcfl/pms-saas/branches)和[在审 PR](https://github.com/datongcfl/pms-saas/pulls)。**试用者保持原入口。开发候选未获更新试用版、部署或对客营业授权。**

| 对象 | 可核对的依据 | 怎么用 |
|---|---|---|
| 已合并主线 | [dd3628a](https://github.com/datongcfl/pms-saas/commit/dd3628a95d3190e53fdfb3c48e910bf4bb0d0f56) · 含 desk · 数据库 0030 | 判断后台能力和依赖。desk 为当前唯一门店入口 |
| 试用参照 | [trial-001-clean](https://github.com/datongcfl/pms-saas/tree/trial-001-clean) · `e7f9da9` · 0030 | 公开清理版，不含本机数据。只读参照。试用机的实际安装与数据另行保留，不能用标签替代本机备份 |
| 正式交付 | [Releases](https://github.com/datongcfl/pms-saas/releases) | 核对时没有正式发行版。包版本表示开发阶段，产品规划 V1.1 和数据库编号分别管理 |

## 当前决策

| 已确定的事项 | 影响及边界 |
|---|---|
| 只保留一条门店 UI 发展路线 | [desk](apps/web/desk) 为今后的门店入口。保留房卡、日历和原单办理路径，按岗位任务增减。[工作台方案](docs/final-001-design.md)中尚未实现的交互仍是目标，依实际试用修订。原型和 [B10 历史布局](docs/B10-workbench-ui.md)仅供回归追踪 |
| 业务以最新明确裁定为准 | [2B 任务原文](docs/2B-approved-task-order.md)已裁定免押、早退、超住补锁和联房分摊，覆盖早期 C08 待决表述。逐笔追溯与金额守恒继续执行。详见[业务规则和权限](docs/product-map.md) |
| 一个主线，多个短期任务 | 沿用当前主线（含 desk）。新增任务从已核对的主线拆分。每份合并申请标记前端入口、后端依赖和数据库版本。冻结版只通过单独授权更新 |
| 验收与发布分开 | 合并只说明代码进入主线。必须区分开发自测、托管检查、独立复审、整版验收、批准更新试用版和对客放行，证据不跨版本继承 |

## 在审工作和集成风险

- [#55 · S06](https://github.com/datongcfl/pms-saas/pull/55) 是草稿，存在合并冲突，基线为旧 main。需 rebase 到含 desk 的最新 main，处理冲突与 CodeQL 高严重告警，并用实际 desk 构建复验。合入前须协调 0031、API、Worker、维护状态与桌面只读提示。
- [#56 · 另一布局](https://github.com/datongcfl/pms-saas/pull/56) 改动旧 `apps/web/src` 工作台。因目已确定只保留 desk 一条 UI 路线，建议核对遗漏功能后关闭，保留历史。
- [依赖更新](https://github.com/datongcfl/pms-saas/pulls?q=is%3Apr+is%3Aopen+author%3Aapp%2Fdependabot) 分开处理。先核对依赖告警、锁文件和 Node 24 兼容性，保留双入口构建与旧库升级回归。

## 下一步

1. 更新验收索引，绑定 #57 合并提交。
2. 处理 #56：核对后关闭。
3. #55 rebase 到最新 main，解决冲突与扫描问题，用 desk 复验后交审。
4. 依赖升级分批处理。

实际试点前仍需核对隔离、容量、单店恢复、退出、故障回退、最小授权和实机结果。
