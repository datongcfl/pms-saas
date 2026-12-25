# B05 班次预览高流水性能修复（0022）

本批只修 B05 班次预览的读取性能与超时错误映射。不改交班、封班、金额归属或权限规则，不调大 `statement_timeout`，不降低 RLS，也不启动 B08。基线 `a0a08229`（0021）。

## 复现与根因

临时 PostgreSQL 17.12 UTF8、Node v24.24.0、两个 API、一个合成门店（一房一住单）。用正式 `/reservations/:r/folio` API 以 1 分钱 `room_payment` 连续入账 250 笔，先不开班；随后仅为了读查询容量测量，用 set-based 测试夹具把同样形态的已入账行/待归集行补到 2000 笔。2000 笔补数只用于 EXPLAIN 读数，不当作 2000 笔业务写入或真实支付验收。

基线 `a0a08229` 上实测：

- 250 笔后 `GET shifts/preview` 约 1511ms 返回 503 `IDENTITY_NOT_READY`；2000 笔后约 1652ms 同样 503。
- `EXPLAIN (ANALYZE, BUFFERS)` 的 250 笔计划（统计信息过期时）：`Nested Loop` 执行 15,558ms，`Rows Removed by Join Filter: 31125`，`shared hit=344577`。优化器只在 `(tenant_id, property_id)` 上用索引，把 `folio.id = queue.folio_id` 留在 Join Filter 中，逐行重跑 `pms_app.inventory_staff()`/`pms_app.b05_cashier()`。
- `ANALYZE` 后 250 笔：`Hash Join` 执行 294ms，`shared hit=5826`；其中 `folio_entries`（250 行）Seq Scan 含 `inventory_staff(tenant_id,property_id,false)` 过滤耗时约 126ms（2817 buffers），`shift_receipt_queue`（250 行）Seq Scan 含 `b05_cashier(tenant_id,property_id)` 过滤约 168ms（3006 buffers）。
- `ANALYZE` 后 2000 笔：`Nested Loop` 执行 2127ms，`shared hit=50351`；`folio_entries` Seq Scan 约 983ms（20345 buffers），`shift_receipt_queue` 以主键索引扫描 2000 次，逐行过滤 `b05_cashier` 约 1140ms（30003 buffers）。

结论：慢点不在连接本身，而在 **每一行对 `b05_cashier()` / `inventory_staff()` 的 RLS 权限函数求值**（内部还会重复查员工、成员、岗位、门店授权）；接收流水一多就线性放大到超过既有的 1500ms `statement_timeout`。统计信息未收集时还会选择只带两列的嵌套循环计划，把小数据量也放大到十几秒。超时 SQLSTATE `57014` 最终又落到通用兜底，被误报成 `IDENTITY_NOT_READY`。

## 修复

- 新迁移 `db/migrations/0022-shift-preview-projection.up.sql` 只新增两个 `STABLE SECURITY DEFINER` 的只读投影函数：
  - `pms_app.b05_shift_totals(p_shift uuid)`：当前班次的对外收退款分渠道汇总；
  - `pms_app.b05_pending_totals(p_after uuid)`：当前待归集窗口的分渠道汇总。
  - 两者从当前事务 `pms.tenant_id` / `pms.property_id` 取门店，先用 `pms_app.b05_cashier(t,p)` 复核当前岗位和门店权限，再通过既有的 owner/in-scope 策略读取 `shift_receipt_allocations` 或 `shift_receipt_queue` 与 `folio_entries`，只返回按方式聚合的件数和金额。未开放原始客账或明细行。
  - `REVOKE ALL ... FROM PUBLIC`，只 `GRANT EXECUTE ... TO pms_web_runtime`。没有 BYPASSRLS 角色，没有改表或索引，迁移不改写应用数据；运行时角色的行级策略保持启用。
- `packages/storage/src/b05-shifts.ts` 的 `sourceTotals` 在 `b05ShiftReadReady`（主线迁移 ≥ 0022）时调用上述投影；旧库版本继续走原来的查询，旧版本回归不丢。
- `apps/api/src/identity-routes.ts` 把 PostgreSQL 查询取消（`57014`，含 `statement_timeout`）映射为 HTTP 503 `REQUEST_TIMEOUT`，不再伪装成 `IDENTITY_NOT_READY`。其他未知数据库错误仍保留原兜底。`apps/web/src/c09-finance.ts` 增加该错误码的中文提示。
- 未改 `statement_timeout`（仍为 1500ms），未削弱旧 RLS 或删除断言。

## 验证

- 本机 Windows x64、Node v24.24.0、临时 PostgreSQL 17.12 UTF8、Chromium 149.0.7827.55：`npm run lint`、`npm run build` 通过。
- 新增 `tests/integration-b05/high-volume.test.mjs`：250 笔正式 API 入账后预览 200（约 84ms，`pendingCount=250`）；补到 2000 笔后预览 200（约 22ms，`pendingCount=2000`、净额 2000 分）；用无配置和 `housekeeping` 岗位直调投影均以 42501 `B05_SHIFT_READ_DENIED` 拒绝，`admin` 上下文返回 2000；锁定营业日制造真实 `statement_timeout` 后返回 503 `REQUEST_TIMEOUT`，解锁后恢复 200；开班后再确认当前班投影 `summary.count=2000`。
- 新增 `tests/integration-b05/migration-0022.test.mjs`：0021→0022 后全部应用表行数据逐项不变；两个函数 `prosecdef=true`；`PUBLIC` 无 EXECUTE，`pms_web_runtime` 有 EXECUTE。
- 旧 B05 套件按 0019 夹具原样运行 14/14 通过（含新用例）；另临时把 B05 普通夹具迁到 0022 运行全部 14/14 通过（临时改动不提交）。修复前后同一读数：250 笔预览 1511ms/503 → 84ms/200；2000 笔 1652ms/503 → 22ms/200。
- 这些都是单机合成样本读数，不是 p95、生产容量或 SLA。本次未改付款写入路径，250 笔 API 写入仍约 20–25 秒；2000 笔由测试夹具 set-based 补齐、仅用于读计划验证。真实门店、真实历史 SQLite、真实资金/OTA/渠道、生产部署与对客试点仍未验。
