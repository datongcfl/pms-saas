# 2B-1 · 账务与夜审候选

基线 `2ffcdda77b28f5a5689d5462ee0c8a5987e84617`（0012）。本候选仅进入 2B-1，0013 迁移；不启动正式前台 2B-2、C10 或后续业务。唯一产品源码及迁移写入人为 6.1，新增测试与 C03 清理由测试专员准备后集成；六号未参与实现，绑定候选 SHA 独审。最终定稿原文由主控在 docs 归档，不以本说明替代原文。

## 店主新增经营裁定（2026-12-21）

1. 所有渠道订单可选显式免押金入住，不默认为免押。存在可转预订定金时仍转为入住押金；免押同时有转入或新收押金为矛盾参数。
2. 联房收款默认待收比例，可均分或手改，属于 2B-2 界面实现，本候选不提前做。
3. 在住订单可提前退房，已审房费加显式违约金形成已发生应收。违约金允许零；未住区间释放，多收房款及押金按原渠道退回。
4. 超住缺价由夜审提示，经理或管理员显式确认当日补锁快照后才可日结。补价不等于延长合同或覆盖接续预订；不要求小店另设店长。

这些是新增裁定，不改变 V1.0/V1.1 原文历史。

## 员工接口契约

- `POST /properties/:p/reservations/:r/check-in` 新增显式布尔 `depositWaived`。无押且无转入时只有 true 可成功；错误类型或与新押金/转入定金同时存在拒绝。免押不写零分资金流水，在订单、账户、回执和首次审计记录保留标记与经办人。
- 单房 `check-out` 保留 `quoteVersion`，早退新增 `earlyCheckoutFeeCents`（非负安全整数分），退款为 `refunds:[{category:'room_payment'|'stay_deposit',originalId,cents,method}]`。当日零晚零费用也必须明确传零。原报价、费用、每笔原流水退款、状态、清扫、审计、事件及回执同事务。
- 联房 `checkout` 支持 `earlyCheckoutFees:[{reservationId,cents}]` 与按房退款。原 `refunds` 未带 category 的旧请求仍解释为 stay_deposit，原操作冻结摘要不补默认值。单房主付先早退不改其余房间及主付追溯。
- `GET /night-audit/preview` 无缺价时正常预览；缺价时 `ready:false,missingPrices` 且仍返回预览版本。`run` 没补齐则 `409 NIGHT_PRICE_FROZEN_MISSING`。零分是有价，不是缺价。
- `POST /properties/:p/reservations/:r/night-price`：当前 `stayDate`、非负安全整数分 `cents`；命令 `night.price_lock`，仅 admin/manager；原号查回执同一权限。事务持有门店财务、营业日、房型/房晚、预订锁，复核启用、维修和接续占用，再追加 `confirmed_manual` 快照。合同快照及合同结束日不改。

早退费用单列 `early_checkout_fees`，只追加正费用，零元不造流水。实时及新归档对账单列当日费用，不与 external 实收混淆；历史 `day_audits` 不回填。原合同 plannedCents 只累计 public_calendar，补锁价格按实际 nightly_postings 进入应收。

## 0013 历史与进程保护

新增联房时间和营业日，分别按不可变分摊凭证有唯一证据时回填，未知保留 null。迁移 owner 在同一事务的表 DDL 锁下临时取消 FORCE，核验并回填后立即恢复 FORCE，不授 runtime 额外权限；任何错误整事务回滚。孤立 operation 先拒绝，不删除历史。新写时间与营业日由数据库从当前业务上下文产生，检查约束阻止缺字段；退款在显示时依原交易关系排在原收款后。

事务 local 的 `pms.business_write_version=0013` 配合新增写门，包含 operations、纯联房建组、资金、状态、夜审和快照写。新 API 仍支持旧库原有能力，新增能力只在 0013 提供；旧 API 在线跨版本新写返回503，旧成功操作可由获权新 API 原号查询/重放。老0012进程重启和 readiness 失败关闭。新 Worker 未注册事件不谎报 done。

## 验证与未验

执行 `npm ci`、lint、build、契约、C01–2A 全套及新增 `npm run test:integration:2b1`。新增套件必须串行，使用临时 PostgreSQL17、双 API、真实 Chromium；`PMS_2B1_OLD_API_ENTRYPOINT` 指向精确0012独立构建，既有2A套件仍保持精确0011旧入口。CI 两份旧源码分别检出，不替换基线。具体结果和候选完整 SHA 不预填，由主控交付绑定。

只用合成数据；未验用户 Windows 实机、真实历史库升级/回退、生产与真实支付，不因本轮通过销掉历史正常关闭卡顿。没有合并或发布授权。
