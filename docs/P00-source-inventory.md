# P00 · 单机源码基线盘点

来源：datongcfl/pms-lodging @ `678193383ad62f3994d5ae68d790ae7b57e371f6`；以该提交只读文件为依据。源仓 `main` 核对时对应该提交。此次不接触已安装的单机实例，不读用户数据库。

| 清单 | 实际静态计数 | 口径 |
|---|---:|---|
| HTTP 声明 | 130 | 12 个文件开头的 app/router HTTP 动词，包含生产 SPA 通配声明 1 条；不把中间件/挂载算作路由，不等于不同 URL 或运行时请求 |
| AI / 开放工具 | 27 | toolRegistry.ts 18，汇入 toolRegistrySettings.ts 的 9；不同账号可见和可执行能力另验 |
| SQLite 业务表 | 22 | 初始基础 DDL 21、在住故障表 1；不算 SQLite 内部对象，也不重复计增量 DDL |
| SQLite 版本 | v17 | dbMigrations.ts 的 SCHEMA_VERSION；不是任一真实在用数据库实测 |

| 路由文件 | 声明 |
|---|---:|
| server.ts | 3 |
| server/modules/auth.ts | 8 |
| server/modules/routesExternal.ts | 20 |
| server/modules/routesIssues.ts | 6 |
| server/modules/routesPms.ts | 9 |
| server/modules/routesSettings.ts | 28 |
| server/modules/routesSettingsClear.ts | 5 |
| server/modules/routesReports.ts | 18 |
| server/modules/routesRoomFaults.ts | 2 |
| server/modules/routesReservations.ts | 19 |
| server/modules/routesReservationAttendance.ts | 8 |
| server/modules/routesManualPrice.ts | 4 |

在已获授权的旧仓源码克隆根目录（Bash）执行只读命令，命令读取固定提交：
```bash
s=678193383ad62f3994d5ae68d790ae7b57e371f6
git grep -c -E '^[[:space:]]*(app|router)\.(get|post|put|delete|patch|all|head|options)\(' "$s" -- server.ts server/modules/{auth,routesExternal,routesIssues,routesPms,routesSettings,routesSettingsClear,routesReports,routesRoomFaults,routesReservations,routesReservationAttendance,routesManualPrice}.ts
git grep -c -E "^[[:space:]]*name:[[:space:]]*'" "$s" -- server/modules/{toolRegistry,toolRegistrySettings}.ts
git grep -n -E 'SCHEMA_VERSION =|instance\.pragma|instance\.exec\(IN_HOUSE_ROOM_FAULT_SCHEMA\)' "$s" -- server/modules/dbMigrations.ts
git show "$s:server/modules/dbMigrations.ts" | sed -n '/^export function createBaseTablesSql/,/^}/p' | grep -c -E '^[[:space:]]*CREATE TABLE IF NOT EXISTS '
git show "$s:server/modules/inHouseRoomFaultSchema.ts" | grep -c -E '^[[:space:]]*CREATE TABLE IF NOT EXISTS '
```

可复查声明清单时，把前两条的 `-c` 换为 `-n` 查看每一个声明及位置；第三、四、五条定位 DDL 和创建顺序。后续最终候选需逐条登记迁移、替代或禁用及证据；本 PR 不宣称已迁移。P01 的 npm、运行时及 F01–F08 隔离诊断另验。

## 单机发布与升级

- 代码交付：从 `main` 开分支，通过 `npm ci`、`npm run lint`、`npm run build`、`npm test` 后提 PR；仅店主合并，不直推 `main`。见固定基线 [AGENTS.md](https://github.com/datongcfl/pms-lodging/blob/678193383ad62f3994d5ae68d790ae7b57e371f6/AGENTS.md#L42-L45)。
- 单机生产安装或重新部署：Node.js 24，按锁文件执行 `npm ci`，再执行 `npm run build` 和 `npm start`；缺少构建产物直接报错，不回退到开发服务。见固定基线 [README.md](https://github.com/datongcfl/pms-lodging/blob/678193383ad62f3994d5ae68d790ae7b57e371f6/README.md#L5-L27)。
- 数据库结构升级须做增量迁移、提升版本，保留升级前自动备份，不删库。见固定基线 [AGENTS.md 第 5 条](https://github.com/datongcfl/pms-lodging/blob/678193383ad62f3994d5ae68d790ae7b57e371f6/AGENTS.md#L46)。本节只核对固定版本源码和文档，不是正式实例升级或试装实测。
