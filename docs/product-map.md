# 门店产品全景与验收边界

面向中小酒店，先让不同岗位连续完成开店、预订、接待、结账、交班、夜审和次日接班。**后续门店界面只在 [desk](../apps/web/desk/main.tsx) 上增减**，共用组件和后台规则继续复用。平台运维另设入口。下表用于判断一项能力能否交给试用者。

| 版本 | 可据此确认的范围 |
|---|---|
| [主线 dd3628a](https://github.com/datongcfl/pms-saas/tree/dd3628a95d3190e53fdfb3c48e910bf4bb0d0f56) | 已合入至 [S05](S05-property-recovery.md)（历史基线 [88cab89](https://github.com/datongcfl/pms-saas/tree/88cab8986e113c0887ac2a8a4b7d7d1b58cdf84a)）与 [#57 门店工作台 001](acceptance-index.md#desk-001-sealed)，数据库 0030，默认入口为 `desk`。主线 [Cloud C01 53266923575](https://github.com/datongcfl/pms-saas/actions/runs/53266923575) 29/29 通过。 |
| [试用冻结版 e7f9da9](https://github.com/datongcfl/pms-saas/tree/e7f9da9461dedc196d3d46355e88f4c3c8d2d3ba) | `trial-001-clean` 保留试用界面，作为比较及退回参照。仓库不含本机试用记录，标签不能证明本机在运行哪个构建。 |
| [开发快照 0f221a4](https://github.com/datongcfl/pms-saas/tree/0f221a463624da35538f24b9a45d1ad9e9a08ed5) | 独立构建 `npm run build:desk`。下列“已接”指页面能发起对应请求。“已验”指下方相应的开发用例，整版验收另记。新提交需按新版本复验。 |
| 基线外分支 | [#55](https://github.com/datongcfl/pms-saas/pull/55) 的 S06 和迁移 0031 尚未合入上述主线，接入时需基于 `dd3628a` 核对维护状态、旧进程拒写、后台任务、恢复路径及 CodeQL 告警并以 desk 复验。[#56](https://github.com/datongcfl/pms-saas/pull/56) 已按 desk 单一 UI 路线关闭（保留分支 `ui/align-pms1-workbench`）。 |

## 从页面查到后端

[房态与查单](../apps/web/desk/Board.tsx)、[新建预订](../apps/web/desk/Booking.tsx)、[原单与岗位菜单](../apps/web/desk/Tasks.tsx) 对应 [API 入口](../apps/api/src/identity-routes.ts)及[分模块路由](../apps/api/src)。下表列关键路径，省略 `/api/saas/v1`。`/auth`、`/me` 从根路径起算，其余前置 `/properties/:p`。用 `R` 表示 `/reservations/:r`，`G` 表示 `/linked-groups/:g`。具体请求方法和参数按路由核对。

| desk 已接入口 | 主线已有业务与接口 | desk 已验或待补的关键场景 |
|---|---|---|
| 登录、选店、员工权限、门店档案 | C03/C05 · `/auth/login`、`/auth/invitations/claim`、`/me/properties/select`、`/me/staff`、`/me/catalog`、`/business-day/initialize` | 已验店长登录选店、切客房。新员工设置密码，已有员工在选店页领取邀请。[身份回归](../tests/desk/identity.test.mjs)覆盖新旧员工、重复领取、换班锁屏和重新认证。已验空店启用、跨店同房号和切店旧查询丢弃。撤权需按具体办理步骤复验。 |
| 今日房态、排房日历、有效及历史订单 | C06/C09/B07 · `/workbench`、`/realtime/tickets`、`/realtime/stream`、`/reservations`、`/shifts/orders` | 已验 7/30 天切换。默认查营业日起 30 天有效单及逾期在住，可扩至全部日期或含历史。每页 50 笔，可跨页查房号、订单号、渠道单号。已验待排房与跨窗口定位。 |
| 房价设置、新建预订 | B01 · `/daily-rates/range`、`/hourly-rules`、`/price-limits`、`GET /price-preview`、`GET /availability`、`POST /reservations` | 已验过夜缺价、迟到报价、按 Esc 后取消关闭保留输入、两晚建单并回原单。已验钟点落单、两晚价格互换仍拒绝旧报价、夜审后过期到店拒绝。同号重放不重复建单。 |
| 原单排房、入住和变更 | C06/C07/B01/B02 · `R/assign`、`R/check-in`、`R/change-preview`、`R/move`、`R/reschedule`、`R/extend`、`R/convert-overnight`、`R/cancel`、`R/no-show` | 已验两晚无连续同房、换房留清扫单和续住。补验锁房确认、退订定金和续住冲突后的原单。 |
| 原单账务、联房和开票记录 | C07/C08/2A/2B/B04/B10 · `R/account`、`R/folio`、`R/misc-charges`、`R/invoice-note`、`R/checkout-preview`、`R/check-out`、`G/folio`、`G/checkout-preview`、`G/checkout` | 已验免押、原路部分退款、非均分联房、主付先退、合并退房和末步失败回滚。核对客账、班账和日报到分。补验早退、冲销及更正留痕。 |
| 房务中心、清扫与维修 | B03 · `/cleaning-orders/:id/assign`、`/cleaning-orders/:id/confirm`、`/rooms/:id/faults`、`/room-faults/:id/resolve`、`/maintenance` | 已验切客房后无价格、建单、审批入口。已验跨日缓冲匿名占用和获授权前台清扫后再入住。补验派工撤权与维修重叠。 |
| 交接班、未结与待退、断网指引 | B05/B09/B10 · `/shifts/overview`、`/shifts/unsettled`、`/shifts/preview`、`/shifts/handover`、`/shifts/seal`、`/operations/:op` | 已验断网隐藏日历、显示空表链接、联网恢复。房态概览最多 100 笔，未结与待退按每页 100 笔另查，待退优先。已验第 101 笔、丢回执查原号、交班与接班。补验空档收款只归集一次。 |
| 夜审、业务审批 | C08/B01/B07 · `R/night-price`、`R/price-adjustments`、`/approvals`、`/approvals/:id/approve`、`/night-audit/preview`、`/night-audit/run` | 已验提交夜审申请且营业日未变。已验本人审批被拒，值班经理拒绝不执行、批准后只推进本店一天，次日店长直接夜审。补验审批旧预览失效。 |
| 经营报表、渠道核账、导出 | B06/B08 · `/reports/operating`、`/me/reports/operating`、`/reports/channel`、`/exports/operating`、`/exports/channel` | 补验只合并获授权门店，按合计分子分母重算指标。渠道手工核账，表格只导出单店。 |
| 问题反馈、打印 | B08/B09/B10 · `/feedback`、`/attachments`、`/feedback/:id/status`，打印由浏览器处理 | [反馈专项](../tests/desk/feedback.test.mjs)核对来源、构建与原号重试；[连续营业用例](../tests/desk/operations.test.mjs)已验 desk 80mm/58mm/A4 长账单 PDF 分页、纸宽与单据隔离。补验主动选图去敏、撤权后下载拒绝及真实打印设备。 |
| 服务状态、支持授权、应用授权、门店助手 | S01–S04 · `/subscription`、`/support/grants`、`/integrations/grants`、`/ai/config`、`/ai/ask` | 补验受限时拒新售且原单可履约、撤销支持授权、应用逐笔批准。助手仅模拟指导。 |
| 数据恢复 | S05 · `/recovery/status`、`/recovery/grants`、`/recovery/backups`、`/recovery/backups/:id/verify`、`/recovery/exit/confirm` | 补验独立授权、离线导出核验与单店恢复演练。退出确认仅到 `retention_pending`，页面无生产覆盖还原或删库能力。 |

开发证据见[房态契约](../tests/contract/desk-rooms.test.mjs)、[报价契约](../tests/contract/desk-booking.test.mjs)及[双进程浏览器用例](../tests/desk)。常用工作台路径覆盖 1440、1024、390 三种宽度。[连续营业用例](../tests/desk/operations.test.mjs)用独立合成门店复核两客户三店和联房，其他用例单独验证异常。各模块历史验证见[验收索引](acceptance-index.md)，整版要求见[设计与验收](final-001-design.md)。

## 按当前门店和工作岗位判断权限

“店长”对应本店 `admin`。同一账号有多岗时按当前工作岗核定，切店、换岗或撤权后重读身份和业务数据。表中“可”仍须满足业务状态、版本、授权范围和服务状态。隐藏按钮之外，接口也必须拒绝越权请求。

| 动作 | 店长 admin | 经理 manager | 前台 frontdesk | 客房 housekeeping |
|---|---|---|---|---|
| 启用首个营业日、档案、员工、房价及额度设置 | 可 | 无 | 无 | 无 |
| 房态、预订、入住、客账、退房 | 可 | 可 | 可 | 仅匿名房务 |
| 手工改价、发起改价审批 | 可 | 直改受额度限制，可申请 | 直改受额度限制，可申请 | 无 |
| 夜审、超住补锁、发起夜审申请 | 可 | 可 | 无 | 无 |
| 决定业务审批 | 限他人申请 | 限他人申请，改价还需足额 | 无 | 无 |
| 杂费挂账、冲销、已审调减 | 可 | 仅挂账 | 仅挂账 | 无 |
| 开票登记与误标更正 | 可 | 更正须另授权 | 更正须另授权 | 无 |
| 派工、报修、解决故障、维修锁房 | 可 | 可 | 派工、报修 | 报修 |
| 确认清扫 | 另授权 | 另授权 | 另授权 | 另授权，限本人获派或未派工 |
| 交接班、查班史 | 本店，可按条件接管 | 本店，可按条件接管 | 本人参与 | 无 |
| 经营、渠道、导出 | 本店及同一客户下有管理员权限的门店汇总，单店导出 | 本店 | 无 | 无 |
| 服务状态、提交及查看反馈 | 本店全部，可处理 | 反馈限本人 | 反馈限本人 | 反馈限本人 |
| 支持及应用授权、助手 | 管理授权、配置及使用 | 仅使用助手 | 仅使用助手 | 无 |
| 备份核验与退出确认 | 可，管理授权 | 另授权且版本有效 | 无 | 无 |

[平台服务操作员](S01-service-lifecycle.md)与店内身份分离。[支持人员](S02-support-access.md)仅在本店授权范围内读取诊断信息。[外部应用](S03-open-api-and-mcp.md)只开放获授权的 `list_rooms` 与 `assign_room`。排房需本店管理员逐笔批准，应用再用原操作号执行。业务审批不能替代应用授权。

## 已裁定规则与待决事项

- **房态与核价**　留房 `held_room_id` 只保连续库存，已排房看 `assigned_room_id`。空净、全段可订、此刻可住分别判断。清扫完成后仍要查停用、维修和占用。缺价拦截，明确零价可核算。过夜建单提交预计总分，钟点另带规则版本。仅比较总额无法识别逐晚价格互换。
- **订单变更**　[换房默认保价](B02-stay-changes-cancellation.md)，重算仅动未审房晚。在住续住只延后，缩期走早退。未到须已到到店营业日。取消或未到时原路退款加显式扣留须等于剩余预订定金。终态不能重新启用。
- **入住与结清**　按 [2B 后续裁定](2B-approved-task-order.md)，所有渠道可显式确认免押。早退核对已审房晚、适用杂费及明确填写的违约金，允许填 0，释放未来房晚。多收房款、在押和抵扣分列，退款逐笔追溯原渠道。超住缺价由本店管理员或经理确认补锁，补价不延长入住权。
- **联房与金额**　[钟点转过夜后才可加入财务联房](B01-pricing-hourly.md)。有正待收时按比例预填到分，无权重时手填或明确均分，合计不符拒绝。逾期或已发生差额为正时房卡优先显示已发生差额，同时列出有差异的全程预计金额。仍在押的金额尚未抵扣，补退以实时退房预览为准。未列入概览、读取失败或换房后不匹配时标记差额待核对，点房卡查看原单。房务中心和客房岗隐藏金额。收退结果未知先查原操作号，禁止换号重收。
- **跨班与审批**　[交接班](B05-shift-handover.md)不推进营业日。接班人本人验证，原当班人失去收银资格才可接管。[审批](B07-realtime-approvals.md)可选转交，手工改价额度累计各次差额绝对值。旧预览失效需重新核对，已授权员工保留直接办理路径。

**已定方向，尚未交付**　按[批准排期](PMS-SaaS-V1.1-roadmap.md)先做本店直订沙箱，再评估局部黄页。公开价免登录，主动领本店卡才显示会员价，禁自动入会和储值。待支付 15 分钟后释放，迟到回调不得复活已另售订单。19:30 尾房优惠共用库存，低库存关房优先于 20:30 人工确认 OTA 放量。协议价与挂账、成本分摊与利润报表另验。

**仍需业务裁定**　[普通提示类故障](B03-housekeeping-maintenance.md)是否允许前台自行解决，当前仅管理员和经理可处理。[产品总纲](PMS-SaaS-V1.1-产品与技术总纲.md)中的折扣、渠道条件、资质和费用需另核定。现有渠道核账、收退登记和开票记录均不能证明已接通外部渠道、扣款或开票服务。

**仍需工程验收或授权**　新店还需容量、隔离、恢复、回退、退出和最小支持授权验证。历史迁移单独授权。D01 依赖 B09 与 S05，D02 等 D01 与 S06，D03 等 D02 与完整验收后由所有者裁定。开发验收只用临时合成数据。真实导入、外部调用、生产部署和对客试点均未放行。
