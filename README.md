# 栖云智宿 PMS SaaS

[![CI](https://github.com/datongcfl/pms-saas/actions/workflows/c01-ci.yml/badge.svg)](https://github.com/datongcfl/pms-saas/actions/workflows/c01-ci.yml) [![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)

面向中小酒店的多门店前台工作台。前台按当前门店和营业日看房态、排房和办预订，处理单房/联房入住、收退押金、夜审、结账与交班；客房员工在自己的权限内处理清扫和故障。老板或获权经理可以核对经营报表和渠道回款。**这里是独立云版，不是单机版的远程安装包，也未放行真实营业。**

**最近一次已合并验收：** [主线 `24475804`](https://github.com/datongcfl/pms-saas/commit/24475804efb5c3b3f807488d15dffbd0de180a99)，数据库 0029；[S04 AI 管家与模型治理](docs/S04-ai-governance.md)已验收：仅本店管理员配置启停与额度，合法授权前台、经理及管理员可使用固定操作指导，仅隔离模拟服务，不接真实模型、真实密钥服务或自动经营写入。[主线 CI](https://github.com/datongcfl/pms-saas/actions/runs/52012937377)首轮 26/26 项通过（Linux 275/275、Windows 244/244）；候选旧 Linux B09 切店断言首轮失败，同 SHA 仅重跑失败作业通过，根因继续观察。Windows 测试机不是实体酒店终端，浏览器小票预览不是热敏机出纸，模拟流水不是实际扣款。[验收索引](docs/acceptance-index.md#s04-sealed)列出候选、合并版本、失败记录和保留风险。

**开发中，尚未验收：** S05 单店备份、还原与客户退出（A14、A15），只做隔离合成数据演练，不能据此放行生产还原、真实客户退出或试点。S06 待 S05 验收后启动。

## 门店工作台 · 试用基线 001 清理版

此分支提供独立的门店前端，使用同一套后端接口和数据库结构 0030。初始登录页仅接受员工账号、邀请或找回流程。构建和启动不会自动创建账号、门店、房间、价格或订单。请按下文准备独立的合成环境，并通过受控开通流程设置首个账号。

保留下文的安装、默认构建、契约测试和数据库准备步骤。另执行 `npm run build:desk` 生成 `dist/desk`。在相同的 Web 运行账号与身份服务配置下，用 `npm run start:desk` 启动该入口。默认入口与此入口不要同时占用同一端口。两者的构建产物分别保存。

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
