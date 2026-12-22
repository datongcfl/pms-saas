# B02 · 在住变更、取消与未到

**本批为候选交付；只提草稿 PR，待六号独立复审、主控终审及店主批准。本文不表示已验收、合并或营业放行。**

- 基线：`main` `c04ae7f9cb510bf99970226b2ca5ba9a5f5edf4e`，Tree `87cff28452f17537316485b4d934a2cc5c42be4e`，数据库 `0015`，B01 已封存。
- [店主批准的正式任务单](https://github.com/datongcfl/pms-saas/pull/21#issuecomment-7939705358)；上游依据为 [V1.0](PMS-SaaS-V1.0-开发方案.md) §05 B02、§06 A02/A06/A10、[V1.1](PMS-SaaS-V1.1-roadmap.md) §4.1、[C07 设计冻结](C07-design-freeze.md)、[B01](B01-pricing-hourly.md) 和[任务验收索引](acceptance-index.md)。
- 本批范围：未入住及在住换房、改期、续住、取消、未到、预订定金原路退款与显式扣留核算，以及 C09 原单抽屉交互；增量迁移 `0016`。
- 候选完整 SHA、Tree、六号所验 SHA、CI 链接、实际测试数和证据摘要待同一冻结候选完成后填写。尚未执行的项目不得标为通过。

## 店主裁定与验收不变量

1. 换房默认 `keep_rate`，差额为 0，不占手工额度。`recalculate` 先只读预览并确认报价，仅重算未夜审房晚；已夜审费用、既有手工绝对累计额度及原外部流水不可改写。
2. 在住移动物理房后原房转脏并产生独立清扫任务；未入住换房不造清扫任务。在住换房目标脏、维修、停用、占用或锁房未确认时须明确拒绝，失败不改变原房与账；未来 `confirmed` 预订变更不因当日待清扫状态单独拒绝，但仍核对预约时段的库存、维修、停用与锁房，真正入住时继续严格核对脏房。
3. `confirmed` 取消；`no_show` 还须门店营业日已到到店日。退款逐笔追溯原付款与原支付方式，`sum(refunds) + forfeitedCents` 严格等于剩余预订定金；无定金时两者为 0。不写死扣款比例，不混同入住押金或退房结算，不虚增外部实收。
4. `cancelled`、`no_show` 为永久终态，库存立即释放；原操作号重放以外的所有恢复或新增账务入口拒绝。
5. 未入住改期按目标房型全段日历价预览重核，全段连续房不足拒绝；在住续住仅延后离店并冻结新增房晚，不缩期绕过提前离店核对。钟点单不开放跨天改期。
6. 联房成员变更须刷新新的待收核价，保留历史分摊；原路退款仍追加联房交易与分摊追溯，不使其余成员失效。
7. 多房型、多区间变更遵循统一财务/营业日、房型字典序、全部房晚哈希顺序的锁序；同事务处理业务、审计、回执及事件。禁止失败残留或失响应后重复收退。

## 实际接口契约（当前候选源码，待冻结实测）

实现入口为 `apps/api/src/identity-routes.ts` 与 `packages/storage/src/b02-stay-changes.ts`。以下路径均以 `/api/saas/v1/properties/:p/reservations/:r` 为前缀：

| 方法及后缀 | 用途 | 请求字段 |
| --- | --- | --- |
| `POST /change-preview` | 只读核对，不创建业务操作、收退款、审计或事件 | `selectionVersion`、`action` 及下列相应变更字段 |
| `POST /move` | 未入住或在住换房，命令 `b02.move` | `roomId`、可选 `priceMode`（默认 `keep_rate`）、`quoteVersion`、`expectedTotalCents`；锁房移动还需 `unlockConfirmed:true` 与显式布尔 `roomLocked` |
| `POST /reschedule` | 未入住过夜改期，命令 `b02.reschedule` | `newBegin`、`newEnd`、可选 `roomId`、`quoteVersion`、`expectedTotalCents`；跨房移动锁房单时同上显式确认 |
| `POST /extend` | 在住过夜续住，命令 `b02.extend` | `newEnd`、`quoteVersion`、`expectedTotalCents`；可选 `newBegin` 仅可等于原到店日，`roomId` 仅可等于当前在住房 |
| `POST /cancel` | 未入住取消，命令 `b02.cancel` | `quoteVersion`、`refunds`、显式 `forfeitedCents` |
| `POST /no-show` | 未入住且营业日已到到店日的未到，命令名为 `b02.no_show` | 同取消 |

- 全部请求校验当前 `selectionVersion` 及路径门店与已选门店一致；预览和写入均要求本店 `admin` / `manager` / `frontdesk`。`housekeeping` 不可读此账务预览或执行变更；独立清扫授权仍走既有规则，不依赖必设店长层级。
- 预览 `action` 取 `move` / `reschedule` / `extend` / `cancel` / `no_show`；不是路径中的 `no-show`。改期和续住不接受 `priceMode`，按批准规则系统核价；所有日期严格为 `YYYY-MM-DD`。
- 正式写入要求 UUID `Idempotency-Key`，走 `runPropertyCommand`。同账号、同店、同命令、同操作号且同语义输入恢复原回执；同号异参拒绝 `OPERATION_CONFLICT`。失响应按既有 `/operations/:command/:operationId` 原号回查，不自动换号重做。安全语义输入保留既有 4096 字节上限。
- `change-preview` 返回 `id`、`action`、`revision`、`status`、`kind`、`businessDay`、`quoteVersion`、`pricingUnavailable`、`beforeTotalCents`、`expectedTotalCents`、`deltaCents`、`oldRoomId`、`roomId`、`roomTypeId`、`begin`、`end`、`priceMode`、`roomLocked`、`bookingDepositHeldCents`、`refundableOriginals`，以及逐晚 `nights[{date,cents,posted,source}]`。过夜日期为民用日期；钟点的 `begin/end` 保留时间戳。
- `quoteVersion` 是 64 位十六进制版本指纹，不是授权令牌；绑定动作、租户、门店、员工、权限/选店版本、营业日、订单修订、目标房与核价内容。写事务重新计算并同时比对指纹和预期金额，变化即拒绝，不沿用浏览器旧核价。
- 换房/改期/续住成功回执包含 `id`、新 `revision`、`roomId`、`oldRoomId`、`priceTotalCents`、`deltaCents`、`cleaningTaskId`（不需要清扫时为 `null`）、`begin`、`end`、`roomLocked`。取消/未到回执包含终态、修订、`refundedCents`、`forfeitedCents`，并明确三个结清值 `bookingDepositHeldCents`、`stayDepositHeldCents`、`postedBalanceCents` 为 0。
- `refunds` 为最多 30 笔的数组，每笔 `{originalId,method,cents}`；`originalId` 不可重复，`method` 只取 `cash` / `wechat` / `alipay` / `card` 且必须等于原流水，`cents` 为正安全整数分。`forfeitedCents` 为显式非负安全整数分，允许 0；不得使用布尔、数组或浮点强制转换。
- **技术边界而非统一店规**：单次取消/未到退款数组最多 30 条，且全部安全命令输入仍受 4096 字节上限约束。已有独立原流水退定金入口 `POST /folio`（`category:booking_deposit`、`originalId`、原 `method`、正整数分 `cents`，独立操作号），可在订单仍为 `confirmed` 时逐笔退还并减少剩余在押，再重新预览取消/未到；若已全部退还，提交 `refunds:[]`、`forfeitedCents:0`。这不是扩大退款政策或自动分批执行授权，原渠道/原额度门禁仍在；六号在 PR #22 受审候选 `472d5d8` 独立实测：一次提交 31 笔退款取消返回 422；先经既有入口原路退还 1 笔、重新预览后，剩余 30 笔取消成功，62 条资金账净额为 0。该证据证明批准范围内的分步路径，**不是 31 笔原子单命令**，不改变退款数组或命令大小协议。这项 31 笔路径证据属于历史受审候选；其后的 `3866b7b947fa6371a71b7f5f301c9929cbd52669` 已由主控第 1 轮复验核对全套 108/108 和 CI 6/6，但因下述 F1/F2 暂不放行。本轮返修的新 SHA、全量与 CI 尚待执行，不继承历史绿灯为新候选通过。

### 计价、状态与账务口径

- `keep_rate` 保留当前有效合同价，差额为 0，**完全不写夜价快照、`price_adjustments` 或 `reservation_price_baselines`**；不是将当前有效金额重写为新的原始权重。已审房晚保持原实际挂账。`recalculate` 仅替换尚未挂账且可核价的目标房型房晚；同房型与跨房型均先预览。实际重算、改期和续住通过追加 `system_auto` 调整与有效价基线衔接，不改删原手工调整、原夜价历史或已归档日审，亦不清除已用手工额度。
- 未入住改期检查全段连续房；软排单可在同房型重新选择贯通全段的物理房，不移动其他订单。未显式排房的软占单在 B02 预览与回执中将 `oldRoomId` / `roomId` 按实际排房状态置为 `null`，不把内部 `held_room_id` 展示为已分配房；指纹仍在服务端绑定真实占用与选择。在住续住只延后，**仅 INSERT 原本不存在的新增夜次**，已有冻结行逐字节保持，包括先前人工调整涉及的原始权重、受控超住补锁价及已夜审快照。在住换房的目标可用窗口起点为 `max(原合同到店时刻, 门店当前营业日北京时间 00:00)`，不是系统墙钟；已结束的历史维修/历史占用不再误挡当前换入，当前及未来占用、维修、脏房及其他在住房门禁保持。原合同日期、历史夜价及已审账不随可用窗口改变；逾期在住仍覆盖当前营业日，不因原计划离店已过而漏检。
- 当前源码允许已具备冻结钟点价的钟点单按 `keep_rate` 换房，不允许钟点单 `recalculate`、改期或续住；不新增钟点重算政策。未定价历史钟点单仅允许按真实定金办理取消/未到，不允许借此猜价、入住或变更住期。
- 取消/未到逐笔外部退款追加负向 `booking_deposit` 并追溯原正向流水；扣留额追加内部负向 `booking_deposit` 核销（`method=NULL`，独立 transfer 标识），再写 `booking_deposit_dispositions` 分类记录。两者严格结清原预订定金，不写入 `stay_settlements`，不变为 `stay_deposit`，不制造外部现金实收。
- 若原定金来自 `linked.post`，外部退款仍追加负向 `linked_transactions` / `linked_allocations`，关联原联房交易。取消成员保留历史关联及交易，但不再进入后续可收款/可合退的有效成员集合；其余成员继续独立入住、夜审和结账。
- 本店日核对新增 `bookingDepositForfeitedCents`，随 `accountingCut` 纳入当前及后续归档截面；原 `external` 按实际外部收退款，扣留不是新增外部实收。原账单 `stayAccount` 继续分别返回预订定金、入住押金、已挂房费和结账余额。
- 工作台 `version` 感知订单修订与任务变化；沿用 B01 联房草稿保护，重拉待收余额后要求重新核对新的收款分摊，不回写历史分摊。前端预览绑定选店、岗位、营业日、原单及录入意图；输入或看板版本变化即失效。在住变更要求员工确认已在线下核对身份，系统不录入电话或证件原文。
- 改期日期被清空或浏览器判为无效时，日期辅助计算返回空值并显示明确校验提示，禁用预览/确认而不抛 `RangeError` 或清空整个工作台；重新填有效日期可恢复。联房历史成员按真实状态显示「已取消」「未到」「已退房」等，不再把已取消或未到一概标为已预订；终态成员继续退出可收款/可合退集合。

## PR #22 第一轮 F1 / F2 返修契约

评审来源：[主控第 1 轮终审意见](https://github.com/datongcfl/pms-saas/pull/22#issuecomment-7946706724)，受审旧候选 `3866b7b947fa6371a71b7f5f301c9929cbd52669`。仅在原分支 `feat/b02-stay-changes`、原 PR #22 返修 F1/F2，继续保持草稿；不改 `0016` 表结构，不启动 B03+。

- **F1：续住资源安全上限，非酒店经营策略。** 在原状态、营业日及「必须延后」校验之外，后端要求 `newEnd - currentEnd <= 31` 晚、`newEnd - businessDay <= 31` 晚、`newEnd - originalArrival <= 366` 晚，均包含等号。超限返回 `422 INVALID_STAY_DATES`，在目标房查询、房型锁、`lockRoomNightsUnion` 和逐日查价之前拒绝，不产生业务写入。外层既有财务门禁/操作号 claim 顺序没有改变；不能把本修复写成「从未取得任何锁」。已完成同操作号同参数仍按原幂等规则恢复回执。无效缩期/未延后仍为 `409 EXTENSION_MUST_LENGTHEN`，不与超限混淆。
- **F1 前端同口径。** 离店日期 `max` 为 `min(currentEnd+31, businessDay+31, originalArrival+366, 9999-12-30)`，`min` 为 `max(currentEnd+1, businessDay+1)`；输入超限时禁用预览和确认，明确提示「单次续住最多 31 晚，距当前营业日最多 31 晚，总住期最多 366 晚」。空值或非法日期仍可恢复且不白屏。这些是单请求循环和锁规模的技术约束，不是固定售价、扣款比例、店内免批额度或酒店统一长住政策。
- **F2：清扫门禁按办理阶段区分。** `plan()` 仅在原单 `status === 'checked_in'` 时查询未完成清扫并按 `ROOM_DIRTY` 拒绝换入；未来 `confirmed` 订单改期或换房不把当前待扫单自动当成未来占用冲突，与既有新预订/排房语义一致。未来窗口库存冲突、维修、停用、锁房保护维持；在住换房与真正办理入住仍严格拒绝脏房，不能将「未来可订」误作「现在可住」。前端原先未按当日脏房过滤 `confirmed` 目标，未新增放宽入住的界面逻辑。
- **本轮证据边界。** 后台和前端源码已按上述契约落地；作者红/绿、F1 极端年份与边界值、F2 双 API/真实浏览器、完整旧套及新候选 CI 均以本次实际执行和冻结 SHA 为准。旧候选的 108/108、20 项专项或历史六号结论不替代本轮复验；未执行项不记通过。

## `0016` 实际结构与兼容实现

- `cleaning_orders` 新增 `id uuid` 并将主键改为 `(tenant_id,property_id,id)`；存量 `id=reservation_id`。保留已有 `c08_room_dirty_once` 未完成清扫部分唯一索引。兼容插入触发器使首张旧式退房任务继续可用原订单 ID，重复同单任务采用新 UUID；换房显式生成独立 UUID。`workbench.ts`、客房安全投影与 `confirmClean` 改用任务 ID，每次确认重核该物理房没有在住单。
- 原 `reservation_nightly_prices` 表改名为 `reservation_nightly_price_versions`，主键增加 `version`，新增 `active`。其外键分别引用稳定订单身份和房型身份，不再要求历史夜价房型等于订单当前房型。同名 `security_invoker` 视图只暴露每夜最新有效版本；视图插入通过触发器追加下一版。改期移除未审夜次以追加 `active=false` 版本表达；已审夜次的追加/失效由触发器拒绝，运行身份没有破坏性删除授权。
- 新增只追加的 `reservation_price_baselines`：保存 `total_cents`、`adjustment_sequence`、经办人、命令、操作号、追加序号及 **`night_amounts jsonb`**（按日期保存 `{date,cents}` 既有有效逐晚向量，分值以整数字符串保存）。有效向量与不可变的原冻结权重分离：后续手工净差额仅按原冻结价权重做**增量**分摊，再加到该向量，不能拿新的合同总价重新分配先前已核定的各晚金额。全零原权重的非零手工差额仍需显式确认均分；负差额若使任一房晚变成负数，在提交前以 `AMOUNT_OUT_OF_RANGE` 拒绝，不留下一笔会污染夜审的调整。`effectiveContract` / `effectiveNights` 使用同一基线与增量口径；已审金额不变，既有手工额度仍由完整手工历史计算，不用净差额替代绝对累计。
- 新增只追加的 `booking_deposit_dispositions`：按订单记录终态、退款额、扣留额、营业日、经办人和原操作号；两个新表启用并强制 RLS，仅授予合法员工范围的 SELECT/INSERT，与 `operations` 建复合外键。
- `linked_transactions_command_check` 扩展允许 `b02.cancel` / `b02.no_show`；其他旧命令保留。渠道单号仍沿用同店非空号唯一语义，跨店和 DIRECT 空号不混淆。
- 锁序为本店 `2a-money/...` 财务门禁、营业日、按 UUID 字典序的新旧房型独占锁，再对新旧全部区间并集按 `hashtextextended` 排序加房晚锁。订单核验、库存变更、快照/账务、清扫、强制审计、回执与 Outbox 保持同事务。
- 新 API/Worker/migrate 接受 `0016`。`b02_write_version` 保护库存、价、账、清扫和状态等受保护表；`operations` 还有提前 claim 门禁，旧进程新号在进入后续锁序前拒绝 `503 DATABASE_WRITE_VERSION_MISMATCH`。已有同号同参成功操作可以只读恢复原回执。新版本不绕过已有 `0011`–`0015` 门禁。
- 固定 `0011`、`0012`、`0013`、`0014` 历史 CI 保留；B02 主升级基线为 `0015` `c04ae7f9cb510bf99970226b2ca5ba9a5f5edf4e`。另固定 `0014` `2cac27cd589a7b896d4a290a2b35565bff3b8737` 构造真实旧未定价钟点预订，验证升级后可取消/未到且不猜合同价。该预览明确 `pricingUnavailable:true` 及三个金额 `null`；既有账户用 `legacyHourly` 标识未知价格，不将展示占位当作 0 元合同。

## 错误码与中文提示

新增业务错误由 `InventoryError` 返回，前端在 `c09-finance.ts` 映射明确中文；无权、选店改变、操作号冲突、缺门市价、脏房或库存冲突沿用现有门禁。下列为当前新增映射，不代表浏览器已逐项实测：

| 错误码 | 状态 / 中文含义 |
| --- | --- |
| `B02_REQUIRED` | 409，当前数据库版本不支持在住变更 |
| `INVALID_STAY_CHANGE` | 422，变更类型、房间、日期、金额或报价参数无效 |
| `RESERVATION_TERMINAL` | 409，原单已终结，不能再次入住、变更或收退款 |
| `CANCELLATION_NOT_AVAILABLE` | 409，仅已确认且未入住的预订可取消或标未到 |
| `NO_SHOW_BEFORE_ARRIVAL` | 409，尚未到订单到店营业日 |
| `HOURLY_RESCHEDULE_NOT_SUPPORTED` | 409，钟点单不办理跨天改期/续住 |
| `HOURLY_RECALCULATE_NOT_SUPPORTED` | 409，钟点换房仅保留原冻结钟点价 |
| `STAY_CHANGE_NOT_AVAILABLE` | 409，订单状态不允许该变更 |
| `INVALID_STAY_DATES` | 422，住期日期不合法，或改期/续住超出相应技术资源上限 |
| `EXTENSION_MUST_LENGTHEN` | 409，在住续住只能延后离店，提前离店走结算流程 |
| `STAY_CHANGE_CONFLICT` | 409，原单或房态发生变化 |
| `ROOM_LOCK_CONFIRMATION_REQUIRED` | 409，锁房跨房移动须确认解锁及目标锁房状态 |
| `STAY_CHANGE_QUOTE_CHANGED` | 409，报价或订单变化，须重新预览 |
| `BOOKING_DEPOSIT_DISPOSITION_MISMATCH` | 409，退款加扣留不等于在押预订定金 |
| `BOOKING_DEPOSIT_REFUND_MISMATCH` | 409，原流水、原渠道或剩余可退额不匹配 |
| `POSTED_NIGHT_IMMUTABLE` / `NIGHT_PRICE_VERSION_CONFLICT` | 数据库防线，已审房晚不可重算 / 房晚版本变化 |

## 可复跑入口与证据约定

```sh
npm ci
npm run lint
npm run build
npm test
npm run test:e2e
npm run test:integration:b02
```

全量还须运行既有 C01–C10（71 项）与 B01（17 项）；B02 新增数以真实执行日志统计，零失败、零取消、零跳过，不用删测试或弱化旧断言获得绿灯。

历史 B01 的 `pricing-fixture.mjs` setup 原先按默认目标执行 `migrate up`，同时严格断言 15 个已迁移版本；新增 0016 后，setup 明确改为 `up 0015`，所有原断言与业务测试脚本保持不变。因此既有 B01 17 项验证的是**当前候选 API 在 0015 数据库的历史兼容性**，不是 0016 完整业务覆盖。生产默认迁移仍为 0016。B02 的实际 0016 新库/升级库须另验 B01 跨阶段零权重改价、转换、累计手工额度等存量功能；覆盖与结果以对应新增用例和证据为准，旧进程拒写/回执恢复不能代替新 API 的正常业务回归。

B02 仅使用 loopback 临时 PostgreSQL 17、两个 API 和真实 Chromium。环境变量：

- `PMS_C02_TEST_ADMIN_URL`：独立合成库，名称沿用 `pms_c01_*` 约定；禁止生产库。
- `PMS_B02_OLD_API_ENTRYPOINT`：独立构建的固定 `0015` 旧 API 入口。
- `PMS_B02_LEGACY_API_ENTRYPOINT`：固定 `0014` 旧 API 入口，仅构造历史未定价钟点预订兼容用例。
- `PMS_B02_EVIDENCE_DIR`：JSON、截图和测试日志输出目录。
- `PMS_B02_CANDIDATE_SHA`：冻结候选完整 SHA；CI manifest 必须核对其 Tree 与当前 checkout 一致。
- `PMS_C01_CHROMIUM_BINARY`：可选本地 Chromium 路径；CI 使用对应 Playwright 浏览器。

CI 分离 `linux-b02` 与 `windows-b02`，不挤占现有 Linux 回归任务时限。证据产物名为 `b02-linux-synthetic-evidence` 与 `b02-windows-synthetic-evidence`；上传前须存在 `B02-environment.json` 并通过文本凭据扫描，命中时阻止上传而不是自动删改失败证据。扫描结果与实际业务证据同包，扫描不能替代人工隐私复核。

## 本轮 B02 测试范围（26 项定义，最终结果待冻结实跑）

当前 `tests/integration-b02/` 含 26 项测试定义：原交付 20 项保持，F1/F2 本轮另加两个文件共 6 项（F1 五项、F2 一项）。原 20 项包含先前 `review-boundaries` 两项与扩入原 `linked` 用例的终态中文断言；下表为源码覆盖索引，不等于 26 项已在最终候选通过。确切执行数、失败/取消/跳过及证据以冻结候选日志、manifest、六号报告和 PR 正文为准。

| 测试文件 / 项数 | 覆盖范围 |
| --- | --- |
| `moves.test.mjs` / 2 | 保价/重算、已审不可改、多次换房与独立清扫、锁房/脏房/维修/占用、异实例对向房型、报价变化、回滚与重放 |
| `reschedule.test.mjs` / 3 | 未入住改期连续房、钟点拒绝、在住延长/冲突/缩期拒绝，以及逾期补锁价和已审快照保留 |
| `cancellation.test.mjs` / 2 | 无定金、全退、部分退扣、全扣；未到日期、原渠道/额度、终态、失败回滚及退款竞争 |
| `pricing-preservation.test.mjs` / 2 | 免费换房不写原零价权重/不豁免后续确认；续住只加新夜次，后续人工差额增量分配而不重分配既有有效向量 |
| `b01-at-0016.test.mjs` / 1 | 真实 0016 上的 B01 跨阶段零权重确认、全生命周期人工额度、普通钟点转全天直到实际夜审结账 |
| `linked.test.mjs` / 1 | 原联房定金退款追溯、取消一员后其余成员闭环、成员换房/续住后的当前待收权重，以及真浏览器准确显示已取消/未到、剔除终态成员操作 |
| `upgrade.test.mjs` / 1 | 真实 0015 在途数据升至 0016，旧进程受保护写口拒写与原成功回执恢复 |
| `legacy.test.mjs` / 1 | 固定 0014 未定价钟点单升级后，以真实定金取消/未到，不虚构合同价 |
| `browser.test.mjs` / 2 | 真浏览器原单换房、取消退扣、响应式/线下核对身份、客房岗位财务入口隔离和具体错误提示 |
| `pending.test.mjs` / 1 | 真浏览器丢响应及重载后沿原操作号核对，无二次换房或重复清扫 |
| `messages.test.mjs` / 1 | 新错误码逐项中文显示（只读响应夹具，仅测提示防线，不替代真实业务拒绝证据） |
| `review-boundaries.test.mjs` / 2 | 清空日期后页面可恢复且不写业务；历史维修不再误挡在住换房，当前/未来冲突、脏房与在住目标仍拒，历史账不变 |
| `f1-extension-limits.test.mjs` / 5 | 普通 40 晚及极端年份在预览/正式提交中拒绝且不扩房型/房晚锁；真实浏览器超限与合法恢复；单次 31、距营业日 31 的独立边界。总住期 366/367 使用明确标注的合成历史长住夹具后走真实 API 核验；原尝试的 336 次逐日夜审链未在 180 秒用例内完成，未延长超时，不能视为真实长链已通过；替换用例及最终结果以冻结代码实跑为准 |
| `f2-future-dirty.test.mjs` / 1 | 当日脏房允许未来已确认订单改期/换房，在住换房与实际入住仍拒；原清扫任务及库存/维修冲突门禁保持 |
| `environment.test.mjs` / 1 | 当前源码、候选 Tree、运行平台/浏览器/迁移与未验范围 manifest |

## 候选验收记录（冻结后补齐）

| 项目 | 状态 |
| --- | --- |
| `npm ci`、类型检查、构建 | 未验 |
| 既有 88 项全量回归 | 未验 |
| B02 专项、双 API、真实 Chromium | 未验 |
| `0015 → 0016` 在途数据升级、旧进程拒写与旧回执 | 未验 |
| 账务零分差、原路退款、失败全表回滚、重放 | 未验 |
| 六号独立复审所验 SHA 与结论 | 待独立复审 |
| Linux / Windows CI 与证据摘要 | 未验 |

## 未开放与未验范围

- B03–B09、会员价/协议价、S01+ 均不启动；不接真实支付、不做生产部署或对客试点。
- 真实门店 Windows 实机、实体小票机、真实历史 SQLite 迁移、真实支付与生产环境未验；托管 Windows CI 不等于门店实机验收。
- 保留正常关闭卡顿历史调查：14 次正常关闭未复现，另做 6 次强制中断对照；不据此销项或改称 6 次故障已修复。
