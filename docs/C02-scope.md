# C02 · 租户、门店与行级隔离

依赖 C01 合并 `ad7d573d5e5bd704ed9c8ff434daaaa22d9d5c99`。本卡仅在独立云仓添加范围结构、运行权限与测试。无营业数据、登录、选店流程、开店接口、任务派发、真实迁移或部署。A01 本卡只验 DB 范围与岗位基础，不代替 C03/C10 的真实客户端验收。

## 数据、职责与边界

| 对象 | 所属范围 |
|---|---|
| `tenants` / `users` | 平台客户标识；独立账号标识，无密码或真实会员信息 |
| `tenant_memberships` | 客户与账号的组合，记录启停与授权版本 |
| `properties` | `(tenant_id,id)` 组合键为可引用门店身份 |
| `property_roles` | 同客户、同门店、同账号的岗位；门店与成员均以组合外键验证 |
| `floors` / `room_types` / `rooms` | `tenant_id` 和 `property_id` 均非空。楼层、房型、房间在门店范围建键和外键，房号仅在本店唯一 |

- `pms_web_runtime`、`pms_worker_runtime` 是两个**不可登录的授权组**。Web 登录账号只加入前者，任务登录账号只加入后者；都不拥有表或模式，无超级权限、BYPASSRLS、创建角色、建库或复制权。不要另加广泛权限。迁移账号另建，只负责数据库结构，不被 API/worker 接受；测试管理员只给临时 PostgreSQL 配置角色、种合成数据。
- [PostgreSQL RLS](https://www.postgresql.org/docs/17/ddl-rowsecurity.html) 和最少表权限同时生效。Web 只读自己的成员、岗位与已授权门店；店长是本卡目录写入的正例，前台只能读取，不提供删除、截断或身份写权限。Worker 只读受信任任务要求的一个门店和房间目录，不读取账号或执行任何任务流程。
- 范围由已认证的服务端调用方传入；不把前端选择、自由文本、用户可提交 SQL 或数据库连接串交给该入口。员工范围校验账号启用、成员启用、授权版本和本店岗位；后台只接受受信任且显式绑定一个门店的任务。`withEmployeeScope` / `withWorkerScope` 的工作回调只允许内部参数化查询，不可自行结束事务或重设范围。
- 范围以 [事务级会话设置](https://www.postgresql.org/docs/17/functions-admin.html#FUNCTIONS-ADMIN-SET) 生效。事务外缺范围默认拒绝；事务开始前与结束后核对清洁，对无法核实为清洁的连接丢弃而不归还连接池。收到 PostgreSQL 明确的 COMMIT 成功后不让清洁探针失败覆盖已知结果；若服务器报告回滚或提交确认未收到，不报告成功。应用客户端没有可直接使用这些数据库角色的入口。
- `0001` 档案验证模式只允许本机合成库名 `pms_c01_*` 且显式设置 `PMS_C01_VERIFY_BOOTSTRAP=1`，不等于当前 C02 就绪。默认当前 API/worker 要求 `0001` 和 `0002`、并核对各自运行身份。

## 用临时合成库运行

以下是 C02 档案模式，只用本机 `pms_c02_*`，设 `PMS_C02_VERIFY_BOOTSTRAP=1`。当前身份阶段用 [C03 说明](C03-identity.md)，不要在默认启动时停留于 0002。

准备独立的 PostgreSQL 17 测试实例，管理员按 [授权组示例](../ops/c02-roles.example.sql) 创建组，**一次性按实例创建**。建立一个测试库、单独的非超级迁移所有者、Web 登录账号及 Worker 登录账号，按上表加入授权组。连接串仅作为当前进程环境输入，不写入 Git；三者分别用自己的测试身份。

```bash
npm ci && npm run build
DATABASE_URL="$C02_MIGRATION_DSN" npm run db:migrate -- 0002
PMS_C02_VERIFY_BOOTSTRAP=1 DATABASE_URL="$C02_WEB_DSN" npm start
# 第二个终端
PMS_C02_VERIFY_BOOTSTRAP=1 DATABASE_URL="$C02_WORKER_DSN" npm run start:worker
```

`0002` 升级通过与 C01 相同的事务迁移入口，默认迁到当前版本。允许从干净库执行或从只有 `0001` 的库增量执行，重复执行不重复写标记；不生成客户、门店、账号或房间。迁移账号与运行账号应完成同一独立测试库配置后才启动。应用仍不创建本地 `pms.db`。

## 回退与检查

本卡不提供 `0002` 破坏性降级。C01 的单卡回退在存在 `0002` 或其他后续标记时拒绝；此前应用仅接受它支持的迁移版本。未来真实升级先经另外授权，做备份和隔离恢复演练；故障时首选协调应用与数据库版本、前向修复或经审批恢复，不用强制删库冒充回退。

保留 C01 的 `npm test`、`npm run test:integration`、`npm run test:e2e`；原 C01 数据库断言仍针对带 `0001` 的档案模式。运行 C02 独立测试：`PMS_C02_TEST_ADMIN_URL="$LOCAL_SYNTHETIC_PG_DSN" npm run test:integration:c02`。它只接受本机 `pms_c01_*` 或 `pms_c02_*` 的独立合成实例，并创建自己的临时库和真实运行账号，退出时清理。覆盖数据库默认拒绝、本店角色差异、两客户三店 101、跨店组合外键、相同物理连接切换/回滚/后台进出、权限不足与数据库版本拒绝、真实 API 和 Worker 启动。CI Linux 使用真实 PostgreSQL；Windows 客户端继续 C01 的静态兼容性测试，不称 Windows 数据库或用户设备验收。
