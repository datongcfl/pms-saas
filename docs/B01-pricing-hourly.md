# B01 · 房价、钟点房与改价

**候选验收文档；待六号独立复审、主控终审及店主批准，不表示已合并或营业放行。**

- 冻结基线：`2cac27cd589a7b896d4a290a2b35565bff3b8737`（0014，M2 已合）。
- [店主本轮批准任务](https://github.com/datongcfl/pms-saas/pull/20#issuecomment-7933094102)；[V1.0 §05 / A02](PMS-SaaS-V1.0-开发方案.md)、[V1.1](PMS-SaaS-V1.1-roadmap.md)。
- 2026-12-21 店主单列新增裁定：通用型 PMS 的经营参数按门店配置；不硬编码固定经营值。钟点房规则按门店/房型，改价额度按门店/岗位；未放权的免批额度为 0 分；0 分不是缺价。
- 店主补充裁定：连住订单的总价手工差额按原逐晚冻结价比例分摊，人民币整数分，稳定余分规则；不覆盖原价快照。
- 若原逐晚价均为 0，非零改价必须经员工显式确认均分，不能自行套用；冻结快照不变。
- 仅 B01；迁移 0015；旧 0006–0014 行为兼容，保留 0011、0012、0013 固定跨版本回归，并新增 0014。C10 夹具显式指定其封存的 0014 目标（所有旧断言、数据和脚本入口原样保留），避免新迁移默认目标改变历史验收。
- 候选完整 SHA、CI 与证据最终以同次 PR 正文和产物为准，未通过的步骤不填写通过。

## 配置和接口契约（0015）
- `hourly_rules`（租户/门店/房型）、`price_limits`（租户/门店/岗位）均各自拥有 revision，初始 1，按当前 revision 更新。钟点时长正整数分钟，缓冲/宽限非负整数分钟，价格非负 CNY 安全整数分。没有配置时不产生默认钟点价格，显式 0 正常。未配置岗位额度默认 0 分，无默示授权。
- `GET/POST /properties/:p/hourly-rules`（`baseMinutes,bufferMinutes,graceMinutes,cents,revision`）及 `GET/POST /properties/:p/price-limits`（`role,limitCents,revision`）。管理员才能改本店配置；合法前台仅使用获准读取/业务操作。
- `POST /properties/:p/daily-rates/range` 半开 [begin,end)，最多 366 日，星期过滤 0（周日）至 6（周六），每个命中日必须提供 `expectedRevisions`。房型与房晚稳定顺序加锁，整体事务；单日接口保留。
- `GET /properties/:p/price-preview` 只读查过夜或钟点价格，明确缺价、0 元及规则版本；钟点报价含预计结束、缓冲截止、超时阈值。正式预订按当刻版本再核，冻结 4 项配置；不写旧单快照。
- `GET/POST /properties/:p/reservations/:r/price-adjustments` 使用合法当前店选择与实际岗位，接收手工整数差额和原因；累计手工绝对值，不用净额替代；管理员或本店额度满足的经理用自己的会话确认。不同店不能授权。无另开审批流。全零权重时必须显式传 `confirmZeroWeightSplit:true`，这一同意进入追加记录、回执及操作语义。原始权重有值时以冻结逐晚价比例按整数分分配，余分按日期稳定排列。全零且确认才均分，余分亦按日期；没有原夜价快照不允许凭空分配。
- `price_adjustments` 和 `hourly_postings` 只追加，RLS ENABLE + FORCE，身份/业务单据/原操作号关联。不会覆写冻结合同价、历史已归档日审或原外部资金流水。

## 钟点业务闭环
本营业日正式入住（有效报价、免押显式确认、重复原号语义、清洁许可维持原先门禁）；在住应收、结算、日核对使用已冻结价和合法差额。退房按原外部记录退款，内部押金抵扣不增加外部实收，生成唯一待扫房。清扫授权确认后才允许下一笔入住，不能因时段结束而跳过尚在住/未清扫。

`POST /properties/:p/reservations/:r/convert-overnight` 按服务器时间和冻结宽限判断，检查本店本营业日、同物理房占用、维修与该日过夜公开价。转换的计费日期为原营业日及次日边界；保护截止保留转换前与过夜结束较长者，不缩短原已冻结缓冲。锁全段、查全段，拒绝时不改数据。仅一晚过夜费用取代尚未结的钟点费用；`system_auto` 不占手工额度，已收押金与房款保留原流水。未结在住钟点单使夜审预览明确未就绪，直接日结返回冲突；已结钟点只记一次。

## 迁移与兼容
数据库 0001–0015 顺序迁移，新增表和列。历史钟点单缺价不回填不猜价。0014 已允许建历史钟点预订但正式入住拒绝；0015 对这些未具备冻结价格的旧单明确返回缺配置，原单/回执保留。未授权生产迁移前必须先排查这种历史未结预订并另定处置，不把可读当可入住。旧 0014 运行进程不得改受新写版本保护的房态、库存、价、结算和账务；新业务写携带 0015 写标识，旧成功操作回执先读。安全切换前应停旧进程、排空待处理操作，正式动作另行批准。

## 复现和证据
`npm ci`、`npm run lint`、`npm run build`、原契约及 e2e、C01–C10；`npm run test:integration:b01`。采用本地专用合成 PG17 和真实 Chromium，双 API 与受限 Worker；只在临时库运行。与 C10 相同的受限正式开通路径。旧 0014 入口由 CI 独立构建；可设置 `PMS_B01_OLD_API_ENTRYPOINT`、`PMS_C02_TEST_ADMIN_URL`、`PMS_B01_EVIDENCE_DIR`，不得指生产环境。CI 产物 `b01-synthetic-evidence` / `b01-windows-synthetic-evidence`。候选相关实测数与 SHA 见同次 PR 和 manifest；本地原始日志与 CI 都不等于真实门店验收。

## 专项验收证据索引
以下证据由 `test:integration:b01` 按真实接口产生，具体结果以本候选的原始日志和 JSON 为准。

| 验收范围 | 可复核证据 |
| --- | --- |
| 两店不同配置；缺价、0 元；快照不可被后改规则覆盖 | `B01-isolated-rules.json` |
| 日期半开区间、星期过滤、旧 revision 拒绝、并发预订 | `B01-range.json`；`B01-browser-weekday-range.json` |
| 前台 +2000 后 −2000 累计绝对值 4000，本店经理授权；不同门店拒绝；事务故障和原号回查 | `B01-manual-pricing.json` |
| 两晚非等价正负改价；舍分顺序、全零显式确认后 1 分分摊；原快照和夜审对账 | `B01-finance-postings.json`；`B01-browser-zero-night-consent.json` |
| 钟点双实例并发，缓冲期拦截，实收与退款、唯一清扫、当日再售；夜审未结拦截 | `B01-hourly-ledger.json` |
| 缺日历价格和接续冲突均拒，转全天不重复收费；跨午夜原保护尾段 | `B01-conversion.json`；`B01-cross-midnight-conversion.json` |
| 0014 运行实例升级以后保护性拒绝、历史回执原号查询/重放、明确拒绝无价旧钟点入住 | `B01-upgrade.json` |
| 0015 原联房两晚完整账、合退、重放、各房清扫，无重复钟点费用 | `B01-0015-linked-regression.json` |
| 真 Chromium 管理员配置及前台权限、预订/入住/退房；非静态截图 | `B01-browser-configuration.json` 和本次浏览器截图 |

## 第一轮主控退回与本轮裁定
评审原文：[PR #21 第一次终审](https://github.com/datongcfl/pms-saas/pull/21#issuecomment-7934928626)，受审旧 SHA `3adab676f49fb603b8f2b6bbf727a80e451de723`。店主确认：现阶段 0015 新建财务联房组仅限过夜单；钟点房独立结账，转换为过夜单后才可加入。联房成员可在原权限、累计额度和未夜审等原门禁下单独改价，新的待收分摊和结账预览重新核对，原流水和历史分摊不可回写。历史版本保留原读口，未新增拆组/改单或混合联房功能。此为本产品当前范围，不是行业强制规定。

- **P0**：转换前的钟点手工调整仍参与累计净价与原权限审计，但不得要求它授权过夜零权重分摊；按已提交的转换流水区分计价阶段。转换后的每笔适用手工调整仍需显式确认。旧记录不改删。复现与回归覆盖 5000+500 → 转 0 元全天 → 确认 +1000 → 当晚夜审 → 原路退多收金额并结账。
- **P1**：联房入口前后端一致；退房表单按每笔 quote.kind 判断早退，防止跨午夜钟点误收违约金。独立成员改价仍保留原限额和夜审限制；刷新联房成员账务后再计算新收款分摊，不调整已经落账的旧交易。
- **P2**：核对实际后端错误码及中文映射；未到钟点宽限时间不能转换，店员能看到具体原因。旧错误码、回执恢复和待办流程保持。
- 行业参照：[订单来了联房调价](https://www.dingdandao.com/document/68c3f719e4b06963d9ecbcc4)、[Oracle OPERA 独立预订关联](https://docs.oracle.com/en/industries/hospitality/opera-cloud/26.5/ocsuh/t_booking_reservations_managing_linked_reservations.htm)、[Mews 小时服务组合](https://help.mews.com/s/article/Promote-other-bookable-services-along-with-stay?language=en_US)。后者的小时服务和住宿同组不等于已证明混合客房合并退房。

- 本轮新增证据：`B01-converted-zero-weight-phase.json`、`B01-linked-quote-per-member.json`（标明仅 UI 的逐单 quote/403 防线测试，无伪造业务写入）、`B01-linked-reprice-actual.json`（真实双 API 及 Chromium）、`B01-P2-conversion-message.json` 和对应截图。旧用例不删不弱化；回归验收仍绑定新候选及实际 CI。

## 未开放和待实机验收
- B02、B03、B04–B09 与 S01+ 不启动；会员价/协议价、企业挂账不开放。
- 真实门店 Windows 实机、实体小票机、真实历史 SQLite 迁移、真实支付、生产部署及对客试点未验。
- 14 次正常关闭未复现卡顿，另做 6 次强制中断对照，不等于 6 次偶发强停。
