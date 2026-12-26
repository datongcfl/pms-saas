# S03　按门店授权的 REST 与 MCP（0028）

**首版边界：** 授权应用可以看本店房态，或为一笔尚未入住的已确认预订申请排同房型房间。两者都不返回房价、住客或账务明细。旧版 27 项工具在这里是核对清单，不是 27 项开放权限。本候选不提供通用命令转发、真实模型调用、外部平台接入、收费或生产试点。S03 的前置是 B09 与 S02；本版基于 [0027 主线](https://github.com/datongcfl/pms-saas/commit/6a8c886af353b450c0ecd4fbfa529e2a2e3c1fc9)。本页描述接口和验收方法，不是验收通过证明。

**店主本批裁定（2026-12-26）：**“管理员授权，排房逐笔审批”。仅本店当前管理员可授权、撤销及明确批准每一笔应用排房；普通经理、前台和客服不因岗位称谓获得上述权限。员工从原前台办理排房沿用已有权限，不新增人工逐笔审批。

## 酒店管理员与应用分别做什么

1. 管理员以本店管理员岗位在工作台打开“外部应用授权”，填应用名、可用工具和明确的未来到期时间。只看房态选 `list_rooms`；需要申请排房才加 `assign_room`。令牌明文只在本地生成、展示一次；服务端不保存明文，之后也没有“找回明文”接口。不要把令牌写入 URL、命令历史、日志、截图或工单。
2. 应用只用自己在该店的凭据访问。房态清单只含 `roomId / roomNo / roomTypeId / state`，每页最多 50 间。把 `nextBefore` 原样作为下一次的 `before`，直到为 null。这不是指定日期或日期区间的可售结论。
3. 写操作不是一步排房：应用提交 `reservationId / roomId / revision` 和原操作号 → `pending`；管理员确认指定门店、应用、预订和房间 → `approved`（仍未改房）；应用凭同一操作号执行 → `executed`。成功结果为本单 ID、排定房间 ID 与新版本。从员工入口和应用入口排房均使用库存服务，不因审批通过而跳过届时房态冲突、订单状态和版本校验。
4. 断响应先用原审批 ID 查结果，或以原号原参数重试；不能换号当作成功，也不能借用别的应用的审批。撤销或到期后，应用不能继续读房态、申请、执行或取旧结果。撤销不是回滚已成功的排房。首版未提供单笔驳回或取消入口；不批准则该笔不能执行，管理员也可撤销整个应用的授权。应用不是酒店员工，也不是 S02 的客服。

### 批准人不是执行人

应用使用独立门店服务身份执行既定排房，不借用管理员登录会话、员工角色或员工授权版本。服务端执行时同时复核本次应用授权、批准记录和原操作号，并核对真实批准人仍有该店有效管理员权限、账户及权限版本仍匹配。失权、撤销或到期的未执行申请不得继续执行。此范围只允许 `inventory.assign` 对已批准的预订做该房间的排房与版本更新，不授权其他员工业务。

核心 `operations` 与 `audit_events` 保存 `caller_kind=application`、`application_grant_id`、`application_approval_id`、`application_operation_id` 和 `approved_by` 五项来源字段。旧 `actor_id` 仍保留真实批准人作为历史兼容责任键，不表示实际调用者为该员工；内部 `operation_id` 与应用提交的原操作号分别记录，复合外键绑定到同店同一审批。库存事件 `inventory.changed` 通过 `audit_id` 关联带上述来源字段的核心审计，不另向订阅者公开凭据或住客资料。员工原命令保留 `caller_kind=employee`，应用来源字段为空。排房变更、执行回执、核心审计和事件应在同一事务完成，不能仅凭审批成功判断业务已生效。

## 路由与传输

统一前缀 `/api/saas/v1`。员工侧沿用登录会话、当前门店选择版本、显式岗位及写操作号；应用侧用独立 Bearer，不使用员工 Cookie 或 S02 客服授权。

| 调用方 | 前缀后路径 | 作用 |
| --- | --- | --- |
| 本店管理员 | GET /properties/:p/integrations/grants；POST 同路径 | 列该店授权，或用凭据摘要、名称、范围、到期时间创建 |
| 本店管理员 | POST /properties/:p/integrations/grants/:g/revoke | 撤销指定授权 |
| 本店管理员 | GET /properties/:p/integrations/approvals；POST /properties/:p/integrations/approvals/:a/approve | 列申请；只批准指定申请，不直接执行业务 |
| 应用 | POST /open/properties/:p/tools/list_rooms | 当期授权下读取房态；允许空参数或 before 游标 |
| 应用 | POST /open/properties/:p/tools/assign_room | 原 Idempotency-Key 提交不可变排房意图；没有排房授权则拒绝 |
| 应用 | GET /open/properties/:p/approvals/:a；POST /open/properties/:p/approvals/:a/execute | 只查所属授权下的单笔结果，或用原号执行已批准申请 |
| 应用 | POST /open/properties/:p/mcp | 同一授权下的本地 MCP JSON-RPC 入口 |

本批只覆盖 **MCP 2025-03-26 的 HTTP/JSON 子集**：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。工具发现按本应用授权裁剪；`tools/call` 返回的文本内容使用与 REST 相同的业务投影。请求/查询/执行共享上述审批记录。MCP 端同一 `assign_room` 工具可用 `{phase:"status",approvalId}` 查结果、用 `{phase:"execute",approvalId}` 加原 Idempotency-Key 执行；不是新增的第 28 项工具。管理员批准仅走员工侧入口，应用不可自批。`assign_room` 的首次工具调用不是最终排房成功。已通过入口身份校验的合法 MCP 请求如遇业务冲突，保留请求的 JSON-RPC id，以 `result.isError=true` 和安全业务错误码返回，不把冲突当作成功状态或输出原始异常。对应 REST 业务冲突仍按 HTTP 409 返回；入口身份缺失、无有效授权仍按 HTTP 401/403 拒绝。没有认证外部 MCP 客户端、stdio、长连接推送或模型服务的兼容性。

## 旧版 27 工具逐项对照

来源：单机 [业务表（18 项）](https://github.com/datongcfl/pms-lodging/blob/678193383ad62f3994d5ae68d790ae7b57e371f6/server/modules/toolRegistry.ts) 与[设置表（9 项）](https://github.com/datongcfl/pms-lodging/blob/678193383ad62f3994d5ae68d790ae7b57e371f6/server/modules/toolRegistrySettings.ts)。未迁移的是**应用接口禁用**，不代表员工的已有功能被取消，也不承诺下批开放。

| 旧名 | S03 状态 | 开放边界或禁用原因 |
| --- | --- | --- |
| get_hotel_overview | 禁用 | 经营汇总不在房态投影内 |
| list_rooms | 迁移：只读 | 仅本店最小房态，不列价格和客情 |
| check_availability | 禁用 | 未开放按日期查可售库存 |
| list_reservations | 禁用 | 不开放订单批量读取 |
| get_reservation_detail | 禁用 | 不开放订单或住客详情 |
| get_revenue_report | 禁用 | 不开放营收报表 |
| create_reservation | 禁用 | 不代建预订 |
| assign_room | 迁移：申请排房 | 已确认、未入住、同房型预订；逐笔审批后执行 |
| update_housekeeping | 禁用 | 不允许应用修改保洁状态 |
| preview_night_audit | 禁用 | 不开放夜审预览或明细 |
| run_night_audit | 禁用 | 不代办日结 |
| check_in_guest | 禁用 | 不代办入住 |
| check_out_guest | 禁用 | 不代办退房结算 |
| update_dynamic_rate | 禁用 | 不改房价 |
| adjust_audited_extra_charge | 禁用 | 不改已审费用 |
| post_folio_item | 禁用 | 不写客账 |
| cancel_reservation | 禁用 | 不代办取消 |
| change_room | 禁用 | 不办理在住房的换房 |
| get_hotel_settings | 禁用 | 不给应用读取整店配置 |
| manage_hotel_config | 禁用 | 不改酒店配置 |
| manage_room_types | 禁用 | 不改房型档案 |
| manage_rooms | 禁用 | 不改房间档案 |
| manage_floors | 禁用 | 不改楼层 |
| manage_staff | 禁用 | 不改员工或权限 |
| manage_housekeeping_staff | 禁用 | 不改保洁员工档案 |
| batch_setup_hotel | 禁用 | 不做批量建店 |
| clear_demo_data | 禁用 | 不提供清库操作 |

## 核验入口与边界

按 A01、A05、A13，检查两客户三店、双 API、同店不同应用、只读与排房两种范围、到期/撤销、原号重放、审批结果归属、审批人失权与员工库存命令一致性。独立复验还需核对应用执行在核心操作、审计与关联事件的真实来源、批准人不被当作当前员工登录主体、员工旧回执兼容；以合法冲突对照 REST 409 与 MCP 同 id/isError、安全错误码，并确认拒绝不产生额外业务变更。对 25 个禁用项只检查拒绝与业务状态不变，不执行其原业务动作。真实 Chromium 用虚构数据检查管理员和非管理员的授权页、切店切岗及旧响应。升级验证从非空 0027 开始，实际运行 0027 编译出的旧 API 并核对升级后的写保护与旧回执；新 worker 需可启动。

代码入口为 `tests/integration-s03/*.test.mjs`。本地与 CI 都须使用隔离 PostgreSQL 17、已编译的 0027 API、临时虚构数据和本地 Chromium；不得连接营业库。CI 定义为 `linux-s03 / windows-s03`，只准上传通过扫描的合成 TAP 和扫描摘要，不上传媒体或原始请求。**本说明不替代同 SHA 实测**：具体命令、通过/失败/跳过数、未验项、独立复审与 CI 记录见该候选 PR；实体酒店 Windows、真实外部客户端、支付、生产历史库及试点不得用托管 CI 抵充。
