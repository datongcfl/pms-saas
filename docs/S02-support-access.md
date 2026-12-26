# S02 客服授权与审计（A01、A13；0027）

## 范围与身份

以 V1.0 S02 原任务、V1.1 总纲及店主本批裁定为准；沿用 S01 的免费基础 PMS 服务边界。客服没有酒店岗位、订阅写权限或代客户经营权限；酒店不设强制店长。无授权时仅按明确客户 ID 查询服务状态，有授权才可读取该授权门店的房间数量（汇总值），不返回住客、房号明细、订单、客账、收退款、密钥或业务写入口。本批不接 MCP、AI、客服工单、恢复、生产或真实数据。

部署方使用可信本地操作员环境执行 `node dist/server/packages/identity/src/operator.js support-provision`，从标准输入提交 JSON（字段仅 account、password、displayName）；新建独立客服身份，不转换已有酒店员工或平台订阅操作员。沿用原身份验证及会话机制；无公开注册入口。房间数量是目录诊断，不是可售库存或经营统计。

## 真实操作入口

前缀 `/api/saas/v1`，下表路径不含该前缀。客户授权、名单、查客服与审计要求当前合法门店的显式 admin 岗位，所有门店接口均核对当期 selectionVersion 和 role，不能借用另一岗位或另一门店。

| 接口 | 契约 |
| --- | --- |
| GET /properties/:p/support/operators/:o | 按客服 UUID 查询姓名，客户核对后才授权 |
| GET /properties/:p/support/grants | 本店授权记录（含有效、已撤销及已过期资料） |
| GET /properties/:p/support/audit | 本店客服专用审计 |
| POST /properties/:p/support/grants | 显式指定 operatorId、purpose=catalog_diagnosis、actions=[read_service_diagnostics]、expiresAt、当前 role 和 selectionVersion |
| POST /properties/:p/support/grants/:g/revoke | 管理员撤销本店指定授权；提交当前 role、selectionVersion |
| GET /platform/support/status/:t | 独立客服按明确客户 ID 仅取服务状态 |
| GET /platform/support/grants | 独立客服本人尚有效的授权列表 |
| POST /platform/support/grants/:g/read | 显式提交 tenantId、propertyId、action=read_service_diagnostics；授权有效才返回 diagnostics.roomCount 及范围标识 |

授权必须有明确未来截止时间；接口采用 UTC 毫秒 ISO，界面明确北京时间。服务端锁内以数据库时钟重查过期和撤销，同店授权、撤销与诊断读取串行，避免把旧授权状态当作放行。客户端不得自行授予权限。授权及撤销通过 UUID Idempotency-Key 留回执，同经办人同号同参返回旧回执，异参或异人冲突；旧回执不证明当前授权有效。授权和诊断审计与各自操作同事务；审计写失败不向客服返回诊断。已知本人的授权过期/撤销后读取被拒可留下本店审计；未知或外店授权 ID 不生成别人的审计。客户、门店、经办人、授权 ID、事件、时间、操作 ID 均按相应审计事件记录。授权和审计列表采用 before 游标，倒序每页至多 50 项，nextBefore 为下一页标识或 null。

无权限返回拒绝，非法字段、动作、截止时间或游标拒绝；重复撤销采用原号回执或明确冲突，不把错误显示成成功。客服不能凭授权自行收款、退款或扩大权限。关闭或受限的酒店仍可明确授予与撤销诊断，不解除原 S01 销售限制。

## 客户端与验收边界

客户页面只在当前岗位展示授权及审计；切店、切岗或退出清理旧投影，不允许旧回执或迟到响应恢复权限。客服诊断显示依赖最新的授权重查：3 秒轮询，最多自成功核查请求开始 5 秒或授权到期（取较早者）即不再展示；超时、失败、撤销、迟到结果不可延长旧显示。这是浏览器客户端清屏边界，不是服务端推送，也不是等待 5 秒才停止服务器访问。服务端逐次、锁内独立判权。

0027 从 0026 升级；必须核对原酒业务行及订阅历史未被重写、旧合法回执可重放而旧进程的新写入被拒。待验项按 A01/A13：两客户三店、双应用实例、实际过期撤销与并发、独立岗位、强制审计失败回滚、分页、受限/关闭门店不恢复销售、真实 Chromium 三宽及迟到响应、原回执和真实 0026→0027 升级；测试入口 `tests/integration-s02/*.test.mjs`（临时 PostgreSQL 17；旧 0026 可执行文件固定于主线 844f269 的独立编译）。托管 Linux/Windows 证据、独审与封存应记录在 PR 和验收索引，不以本说明替代实测。实体酒店 Windows、实体出纸、真实支付、真实历史生产库、试点与以前未验项继续保留；未启动 S03/S05。
