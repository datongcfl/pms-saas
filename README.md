# 栖云智宿 PMS SaaS

[![CI](https://github.com/datongcfl/pms-saas/actions/workflows/c01-ci.yml/badge.svg)](https://github.com/datongcfl/pms-saas/actions/workflows/c01-ci.yml) [![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)

面向中小酒店的多门店前台工作台。前台按当前门店和营业日看房态、排房和办预订，处理单房/联房入住、收退押金、夜审、结账与交班；客房员工在自己的权限内处理清扫和故障。老板或获权经理可以核对经营报表和渠道回款。**这里是独立云版，不是单机版的远程安装包，也未放行真实营业。**

**最近一次已合并验收：** [S05 单店备份、还原与客户退出](docs/S05-property-recovery.md)已合入[主线 `88cab898`](https://github.com/datongcfl/pms-saas/commit/88cab8986e113c0887ac2a8a4b7d7d1b58cdf84a)，数据库 0030。[主线 CI](https://github.com/datongcfl/pms-saas/actions/runs/52038988797) 28/28；Linux 283/283、托管 Windows 252/252。验的是虚构门店的隔离还原与退出准备，不是真实门店恢复营业或删库。[验收索引](docs/acceptance-index.md#s05-sealed)保留失败轮次与未解风险。

**开发中，尚未放行：** [S06 预发布客户端与容量验收](docs/S06-pre-release.md)。试用入口的目标是：店主在手机或电脑上用同一个地址登录，打开真正的 PMS，直接操作新版本里的房态、预订和账务。不是 PR 页面、截图或数据看板。仓库和 CI 不会自动购买或部署云服务器。

## 按场景查文档

| 想做什么 | 入口 |
| --- | --- |
| 看今日房态、7/30 天排房；预订、入住、账单和交班 | [前台工作台](docs/2B2-c09-workbench.md) · [联房收退与分摊](docs/2A-linked-room-folio.md) · [班次核对](docs/B05-shift-handover.md) |
| 维护房价、钟点房、改期换房、清扫维修、杂费 | [房价](docs/B01-pricing-hourly.md) · [订单变更](docs/B02-stay-changes-cancellation.md) · [房务](docs/B03-housekeeping-maintenance.md) · [杂费与冲销](docs/B04-misc-charges.md) |
| 核对经营指标、审批与反馈，打印或导出 | [报表与渠道核账](docs/B06-operating-reports.md) · [通知与审批](docs/B07-realtime-approvals.md) · [附件、反馈和导出](docs/B08-files-feedback-print-export.md) · [经营页面](docs/B09-frontdesk-remaining-pages.md) · [工作台与打印视图](docs/B10-workbench-ui.md) |
| 接手开发或独立复核 | [工作约定](AGENTS.md) · [V1.1 产品总纲](docs/PMS-SaaS-V1.1-产品与技术总纲.md) · [V1.0 开发方案](docs/PMS-SaaS-V1.0-开发方案.md) · [已批排期变更](docs/PMS-SaaS-V1.1-roadmap.md) · [验收索引](docs/acceptance-index.md) |

## 在本地合成环境运行

要求 Node.js 24、npm 和隔离的 PostgreSQL 17 测试实例。只用虚构客户、员工和订单；不要连接门店或共享业务库。准备一个空库，按 [C02](docs/C02-scope.md) 与 [C03](docs/C03-identity.md) 建好迁移、Web、身份、开通和 Worker 的分权账号。下列是 Bash 示例；`*_DSN` 是你本地临时账号的连接串变量，不是仓库附带凭据。

```bash
npm ci
npm run lint
npm run build
npm test

DATABASE_URL="$MIGRATION_DSN" npm run db:migrate
DATABASE_URL="$WEB_DSN" PMS_IDENTITY_DATABASE_URL="$IDENTITY_DSN" \
  PMS_ORIGIN=http://127.0.0.1:3000 npm start
```

打开 `http://127.0.0.1:3000/`。空库不会自动创建账号；[受控开通说明](docs/C03-identity.md#正常入口)说明如何用独立操作员和合成资料开首店。需要后台任务时，在另一个终端设置 Worker 自己的连接和授权门店，不要复用迁移账号：

```bash
DATABASE_URL="$WORKER_DSN" PMS_WORKER_PROPERTY_SCOPES="$TENANT_ID/$PROPERTY_ID" npm run start:worker
```

**怎样验**：`npm test` 仅跑契约测试，不是全量营业验收。数据库集成与浏览器需另备一次性测试库、Chromium；升级对照还需构建指定旧提交。按[实际 CI 步骤](.github/workflows/c01-ci.yml)设好环境，运行相应的 `test:integration:*` 套件（如 `npm run test:integration:b09`、`npm run test:integration:b10`）及 `npm run test:e2e`。不要对营业库执行这些脚本。[C01 启动示例](docs/C01-cloud-bootstrap.md)固定了历史库版本，仅供重放该阶段，不是当前工作台快速启动。
