# 栖云智宿 PMS SaaS

[![CI](https://github.com/datongcfl/pms-saas/actions/workflows/c01-ci.yml/badge.svg)](https://github.com/datongcfl/pms-saas/actions/workflows/c01-ci.yml) [![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE) [![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

独立云版开发仓库，M0 已归档，云端第一项工程底座为 C01。不是可营业产品，不是单机版的远程部署。

- [用户提供的 V1.1 产品与技术总纲原文](docs/PMS-SaaS-V1.1-产品与技术总纲.md)（整体产品目标）
- [用户确认的 V1.0 方案原文](docs/PMS-SaaS-V1.0-开发方案.md)（开发任务与验收）
- [V1.1 已批准研发排期变更](docs/PMS-SaaS-V1.1-roadmap.md)（只调整明确批准的子项）
- [P00 两条产品线、决定与字段字典](docs/P00-boundaries.md)
- [基线来源及复跑清单](docs/P00-source-inventory.md)
- [P01 固定基线复验](docs/P01-baseline.md)
- [C01 合成环境启动、迁移与测试](docs/C01-cloud-bootstrap.md)
- [C02 数据范围、角色与迁移](docs/C02-scope.md)
- [C03 受控开通、邀请与失效端点](docs/C03-identity.md)
- [任务与验收索引](docs/acceptance-index.md)

当前只用合成资料。单机代码参考固定提交，现有单机仓政策不变。坚持 P00 → P01 → L01/L05/C01；P01 未通过不跑功能。C10 是模拟营业里程碑，D03 只交试点判断，不自动上线。

- [2A 同店联房与合成验证](docs/2A-linked-room-folio.md)（#17 已合；不代表可营业）
- [2B 最终执行底稿](docs/2B-approved-task-order.md)
- [2B-2 / C09 前台工作台、兼容边界与复验](docs/2B2-c09-workbench.md)（独立复审与真实门店验收分别记录）

- [B06 经营报表、渠道核账与跨店汇总（A12）](docs/B06-operating-reports.md)
- [B07 房态变化通知与双人审批（A05、A13）](docs/B07-realtime-approvals.md)
- [B05 班次预览高流水性能修复（0022）](docs/B05-shift-preview-performance.md)
- [B08 附件、反馈、打印与导出（A10、A13）](docs/B08-files-feedback-print-export.md)
- [B09 前台剩余页面联调（A08、A09、A12）](docs/B09-frontdesk-remaining-pages.md)
- [B10 B 端工作台 UI 视觉与交互升级（分 3 批）](docs/B10-workbench-ui.md)
