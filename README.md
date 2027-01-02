# 栖云智宿 PMS SaaS

面向中小酒店的多门店管理系统。前台按门店和营业日查房、接待、记账、交班，客房人员处理清扫和报修，店长核对经营和渠道回款。门店、订阅运营、客服按各自身份访问。

**当前用于隔离开发和合成数据验证，尚未放行真实营业。** 已合并基线是 [S05 · 88cab89](https://github.com/datongcfl/pms-saas/pull/54)，数据库 0030。[本次主线 CI](https://github.com/datongcfl/pms-saas/actions/runs/52038988797) 的 28 个作业通过。该记录只覆盖该提交。门店工作台后续开发统一使用 [apps/web/desk](apps/web/desk)，试用者继续用既定版本，开发提交不会自动更新试用机。

## 从哪里开始

| 你想做什么 | 查看 |
|---|---|
| 分清主线、试用版、开发候选，查缺口与下一步 | [当前状态与决定](STATUS.md) |
| 了解能用哪些功能、谁能操作、后台对应什么 | [功能、接口与岗位权限](docs/product-map.md) |
| 确认页面流程、设计目标和验收样例 | [门店工作台方案](docs/final-001-design.md) |
| 接手开发或独立复审 | [工作约定](AGENTS.md) · [审查交接](docs/agent-handoff.md) |
| 查过往验收与发布条件 | [验收证据](docs/acceptance-index.md) · [构建、交付与回退](docs/delivery.md) |
| 反馈问题 | 试用时在工作台点「问题反馈」。公开 Issue 仅限已去敏的合成案例。安全问题按[私密报告说明](SECURITY.md)处理 |

## 在隔离的开发环境启动

使用 Node.js 24 和 PostgreSQL 17。只用临时合成数据。按 [C02](docs/C02-scope.md) 和 [C03](docs/C03-identity.md) 建立迁移、Web、身份、操作员及 Worker 的独立数据库角色。以下 Bash 变量由本机提供。空库无预置账号和房间，按[受控开通流程](docs/C03-identity.md#正常入口)准备合成门店及首个账号。

```bash
npm ci
npm run lint
npm run build
npm test

DATABASE_URL="$MIGRATION_DSN" npm run db:migrate
DATABASE_URL="$WEB_DSN" PMS_IDENTITY_DATABASE_URL="$IDENTITY_DSN" \
  PMS_ORIGIN=http://127.0.0.1:3000 npm start
```

本分支默认打开 [门店工作台](http://127.0.0.1:3000/)。平台人员分别使用 [运营](http://127.0.0.1:3000/#/platform) 和 [客服](http://127.0.0.1:3000/#/support) 入口。后台任务需另开进程，只传入获准的合成门店范围。

```bash
DATABASE_URL="$WORKER_DSN" PMS_WORKER_PROPERTY_SCOPES="$TENANT_ID/$PROPERTY_ID" npm run start:worker
```

`npm test` 只跑契约。完整构建后，按[验证说明](docs/delivery.md)准备一次性测试库和 Chromium，再运行 `npm run test:desk`。旧流程保留兼容回归。升级前要核对实际数据库版本和上一个可退回的构建。

## 按业务查详细规则

- [预订库存](docs/c06-inventory-reservations.md) · [房价与钟点](docs/B01-pricing-hourly.md) · [换房和取消](docs/B02-stay-changes-cancellation.md) · [房务](docs/B03-housekeeping-maintenance.md)
- [单房结算与后续裁定](docs/2B1-business-settlement.md) · [联房](docs/2A-linked-room-folio.md) · [杂费](docs/B04-misc-charges.md) · [交班](docs/B05-shift-handover.md)
- [经营核对](docs/B06-operating-reports.md) · [审批](docs/B07-realtime-approvals.md) · [反馈与导出](docs/B08-files-feedback-print-export.md) · [恢复与退出准备](docs/S05-property-recovery.md) · [单店维护与预发布](docs/S06-pre-release.md)

[AGPL-3.0-only](LICENSE) · 本仓库仅面向云版。单机版在独立仓库维护。
