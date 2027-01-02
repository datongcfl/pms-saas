# 任务和验收索引

以《PMS SaaS V1.0》原文对应的直接依赖与验收段为准。[V1.1 规划变更](PMS-SaaS-V1.1-roadmap.md) 只调整该文件明确列出的子项及放行节点，原父任务与验收仍保留。此索引不授予越过依赖的权限。记录必须绑定已合并 SHA、PR 与 CI；未独立复审、未验或未完成的内容不记为通过。各阶段保留当时的测试和未验记录；回看旧段落时，以后续同项复验为准。

## 已合并基线与未验范围

最新已合并验收见[门店工作台 001（#57）主线记录](#desk-001-sealed)与[第四批 S05 封存记录](#s05-sealed)。下一步与在审候选见[当前状态](../STATUS.md)。下文各阶段保留当时的范围和证据。以下为第三批改动前的历史基线：主线 [`07a8801e`](https://github.com/datongcfl/pms-saas/commit/07a8801efe64888d5f33bbe9dcf939e035b50471)，Tree `93220ad9acb99ea75c46a4f95d1f118c867149a5`，数据库 0024。C10 双客户三店（M2）、B01–B09、B10 三个工作台 PR 和下列收尾已合并；**不等于全部 V1.1 交付，更不等于放行酒店试点**。本页不预记尚在开发或待审的功能。

- **组合主线通过**：[push 51912951833](https://github.com/datongcfl/pms-saas/actions/runs/51912951833) 18/18 个作业成功。按两边各作业的 TAP 计数，Linux 204/204，Windows 173/173，各自失败/跳过/取消均为 0；两平台有重复覆盖，不将其相加称为独立用例数。该次通过不能改写旧 run 结果。
- **仍观察**：历史 [Windows B07 导航连接失败](https://github.com/datongcfl/pms-saas/actions/runs/51873632376/job/160376399884) 和 [Linux B09 打开面板超时](https://github.com/datongcfl/pms-saas/actions/runs/51886617894/job/160418181305) 未取得原现场根因。再次出现时留当次进程、HTTP、页面及时间线。正常读取撞审批锁（#46）和 Windows 原单双标题定位失败（#47）是有证据的另两件事，不能代销旧项。
- **开发完成后另验**：实体酒店 Windows、热敏机实际出纸、真实支付与真实历史生产库迁移/回退。开发机 Windows、托管 Windows、浏览器打印预览、合成数据库里走过的退款都不是上述证据。未授权对客、上线或接触真实资金/数据。
- **S04 合入时的计划，已由文末 S05 记录更新**：第四批已获店主批准；S01–S04 已封存，S05 单店备份、还原与客户退出从 0029 基线启动，直接前置 B08、S02 已满足，尚未验收。本轮只做 S05；S06 等 S04 和 S05，未启动。单店会员/直订、区域黄页、真实 OTA/支付对接及 D01–D03 尚未放行。S05 依赖 B08、S02，S06 依赖 S04、S05；存量迁移 D01 等 B09、S05，D02 等 D01、S06，D03 等 D02。新店不导历史也须单独验隔离、容量、恢复、退出、故障回退及最小支持授权。下表是依赖关系，不是开工许可。
- **其他边界**：已有经营导出不等于 OTA Excel 对账单导入、成本录入/分摊和利润表；协议挂账、组级导出、对外对象存储未据此交付。单一未结清列表及班次预览已做容量专项，但不能代替 S06 多店混合负载、30 并发、长连接、慢店隔离与恢复验收。普通负载偶发关闭卡顿（C07/C08）亦不因单次正常退出销项。

## 任务与直接依赖

- **P00　基线与产品分界**　｜　主控　｜　依赖 无　｜　卡内验收
- **P01　基线复跑与验收环境**　｜　测试　｜　依赖 P00　｜　卡内验收
- **L01　手工入账与审计同事务**　｜　账务　｜　依赖 P01　｜　A04
- **L02　收退款操作号与结果查询**　｜　账务　｜　依赖 L01　｜　A04
- **L03　夜审绑定营业日与预览**　｜　账务　｜　依赖 L02　｜　A05
- **L04　统一逾期余额口径**　｜　账务　｜　依赖 L03　｜　A06
- **L05　退出失败锁屏与身份切换**　｜　前端　｜　依赖 P01　｜　A09
- **L06　审计字段最小化**　｜　后端　｜　依赖 L01　｜　A10
- **L07　房态摘要与历史分页**　｜　性能　｜　依赖 L05 L04　｜　A11
- **L08　单机回归封版验收**　｜　测试　｜　依赖 L04 L05 L06 L07　｜　A07、A08
- **C01　云端工程与持续集成**　｜　架构　｜　依赖 P01　｜　A11
- **C02　租户、门店与行级隔离**　｜　数据　｜　依赖 C01　｜　A01
- **C03　开通、登录、选店与撤权**　｜　身份　｜　依赖 C02　｜　A01、A09
- **C04　云端命令事务与可靠事件**　｜　后端　｜　依赖 C03 L02 L06　｜　A04、A13
- **C05　门店建档、房型与房间**　｜　库存　｜　依赖 C04　｜　A02
- **C06　预订、排房与并发库存**　｜　库存　｜　依赖 C04 C05　｜　A02
- **C07　入住、定金押金与客账**　｜　账务　｜　依赖 C06 L08　｜　A03、A04、A07
- **C08　夜审、结账与日核对**　｜　账务　｜　依赖 C07　｜　A03、A05、A06
- **C09　前台工作台与完整营业演示**　｜　前端　｜　依赖 C08 L05 L07　｜　A03、A09、A11
- **C10　双客户三店独立验收**　｜　测试　｜　依赖 C09　｜　A01、A02、A03、A04、A05、A06、A07、A09、A11
- **B01　房价、钟点房与改价**　｜　库存　｜　依赖 C10　｜　A02
- **B02　在住变更、取消与未到**　｜　订单　｜　依赖 B01　｜　A02、A06
- **B03　保洁派单、维修与在住故障**　｜　房务　｜　依赖 C10　｜　A01、A02
- **B04　杂费、冲销和夜审后调账**　｜　账务　｜　依赖 C10　｜　A03、A04
- **B05　交班、封班与新班**　｜　账务　｜　依赖 B04　｜　A08
- **B06　经营报表、渠道核账与汇总**　｜　报表　｜　依赖 B02 B05　｜　A12
- **B07　实时推送与审批引擎**　｜　后端　｜　依赖 C10　｜　A05、A13
- **B08　附件、反馈、打印与导出**　｜　文件　｜　依赖 B03 B06　｜　A10、A13
- **B09　前台剩余页面联调**　｜　前端　｜　依赖 B07 B08　｜　A08、A09、A12
- **B10　B 端工作台 UI 视觉与交互升级**　｜　前端　｜　依赖 B09　｜　A08、A09、A12
- **S01　客户生命周期与订阅权益**　｜　平台　｜　依赖 C10　｜　A15
- **S02　客服授权与审计**　｜　平台　｜　依赖 S01　｜　A01、A13
- **S03　开放 REST 与 MCP**　｜　集成　｜　依赖 B09 S02　｜　A01、A05、A13
- **S04　AI 管家与模型治理**　｜　集成　｜　依赖 S03　｜　A10、A13
- **S05　单店备份、还原与客户退出**　｜　运维　｜　依赖 B08 S02　｜　A14、A15
- **S06　预发布环境与容量验收**　｜　运维　｜　依赖 S04 S05　｜　A11、A13、A14、A15
- **D01　SQLite 到云端的迁移工具**　｜　迁移　｜　依赖 B09 S05　｜　A16
- **D02　完整模拟迁店与回退**　｜　验收　｜　依赖 D01 S06　｜　A14、A16
- **D03　独立终审与试点决策**　｜　主控　｜　依赖 D02　｜　A01、A02、A03、A04、A05、A06、A07、A08、A09、A10、A11、A12、A13、A14、A15、A16

## 验收剧本

- A01 · 身份
- A02 · 库存
- A03 · 资金
- A04 · 回滚
- A05 · 夜审
- A06 · 逾期
- A07 · 押金
- A08 · 交班
- A09 · 换岗
- A10 · 脱敏
- A11 · 性能
- A12 · 汇总
- A13 · 后台
- A14 · 恢复
- A15 · 生命周期
- A16 · 迁移

P01 的 F01–F08 使用原始可访问的脱敏证据注册。无对应原始证据时标未验证，不补造。真实门店不纳入开发验证。

## V1.1 补充验收（不替代 A01–A16）

以下均是新增证据，不因规划批准而记为通过。

| 放行节点 | 新增证据 | 原验收映射 |
| --- | --- | --- |
| C07 开工前 | C06 与 L08 验收记录已齐（见下方）；仍须核对五项设计定稿；持续占用、双实例竞争、0007 写保护通过；跨周末逐晚计价、后续改价不改原成交快照、未配置价明示 | A02、A04、A07、A08 |
| C07 / C08 | 先单房两晚闭环；押金只结转一次；改名及合法停用后历史房费归属稳定、授权可读；再验联房分摊、主付房先退、重复提交与整组失败回滚 | A01、A03、A04、A05、A06、A07、A10 |
| C09 / C10 | 今日卡片、7/30 天点击排房与基础打印；两个租户三店两个 API 实例、真实 PostgreSQL 和浏览器做两晚合成营业并逐笔对账 | A01–A07、A09、A11；按原任务分别验收 |
| 单店直订沙箱 | 主动领卡与跨店隔离；最小服务身份及撤权；待付 15 分钟、迟到与重复回调、部分退款、日对账；不收线上押金 | A01、A02、A03、A04、A07、A10、A13 |
| 新店试点评估 | 无历史导入；业务门禁通过，验备份恢复、退出、隔离、容量、故障回退和最小支持授权；另行裁定，不等于实际试点许可 | A01、A11、A13、A14、A15；不替代 D01–D03/A16 |
| 区域黄页及尾房 | 过期快照不可作成交依据；拒绝定位可选商圈；19:30 开优惠，低库存关房优先，首版 OTA 放量人工确认并验回执与失败降级 | A01、A02、A04、A10、A13 |

### C07 前已核对的验收记录

- 单机 L08：[PR #39](https://github.com/datongcfl/pms-lodging/pull/39) 已封存于 [`4461f5a`](https://github.com/datongcfl/pms-lodging/commit/4461f5a1174ef9269d278252e64aa1c802192fe2)。独立全量 284/284（零失败、零跳过），按原规则等义复测十项变异、全部检出；未原样执行原脚本。Windows 实机与真实历史库升级仍未验。
- 云版 C06：[#9 · 0007 旧进程写保护](https://github.com/datongcfl/pms-saas/commit/277dc708e120eaf6c7c27502d9679102d6d0243e)、[#12 · 连续占用与锁房](https://github.com/datongcfl/pms-saas/commit/0020c384cc3309842d6995e45f56696812873fda)、[#13 · 逐晚冻结价格](https://github.com/datongcfl/pms-saas/commit/ba5026ae00772440749435efbe38573bc53f225a) 已合入主线（数据库 0009）。交接复审记录：云版 `ba5026a` 契约 23/23、C01–C06 集成及 Chromium 通过；本次仅同步记录，未重新运行。
- 本记录不代替五项设计定稿，不代表 C07 已开工或完成；联房实现、实机和生产验收仍按原节点处理。

### C07 封存与 C08 开工
云版 #14/#15 已合至主线 `81e41ce8eadd653758a31efdd551d5db3b6e34b3`，C07 实现通过阶段终审。C08 只进入单房夜审、日核对与退房；联房、C09 实联及试点仍按原门禁。A03 全过程以后续 C08 候选独立验收，不以 C07 代替。

### C08 单房封存与 2A 联房候选

> 以下为立项时记录。其后 [2A #17](https://github.com/datongcfl/pms-saas/pull/17) 已合入 [`2ffcdda7`](https://github.com/datongcfl/pms-saas/commit/2ffcdda77b28f5a5689d5462ee0c8a5987e84617)（0012，[CI](https://github.com/datongcfl/pms-saas/actions/runs/50849535338)）；免押、早退和超住的后续裁定见 [2B 定稿](2B-approved-task-order.md)。

C08 单房 #16 已合入 `6a2ce620c46ebaa915e478e53686a3ea714191b4`（0011）。本轮只启动已批准的第二批 2A，同店联房组、逐房分摊、原交易部分退款、主付房先退、剩余房原路退押及组合退房；见 [2A 候选合同](2A-linked-room-folio.md)。A03/A04/A05/A07 由新候选绑定 PostgreSQL、双 API 和浏览器证据，不能引用离线脚本当正式实现通过。六号独立复审及最终主控终审未完成前不封存。2B 正式前台、2C/C10 及后批次仍待放行，超住缺价、早退退款、免押未裁定。

### 2B、C09、C10 与 B01–B07 已合并记录（截至 a0a08229 / 0021）

以下记录对应已合入主线 `a0a08229640c76c63f5cf66ec15138d789267574`（2026-12-25，迁移 0021）的 PR 与候选，不能外推到未验项。所列 PR CI 都是对应候选的 `pull_request` run，结果 success；主线 push CI 见本节末尾。

- **2B-1｜免押、提前离店、夜审缺价与 0013 升级（[#18](https://github.com/datongcfl/pms-saas/pull/18)）**：候选 [d6865694](https://github.com/datongcfl/pms-saas/commit/d68656941224a1dda28a47c7e1bfd8452051fb46)，合入 [8427e68d](https://github.com/datongcfl/pms-saas/commit/8427e68d6abfffa8a254ba60c9cd9a2fa71c6142)，迁移 0013。CI [50855845052](https://github.com/datongcfl/pms-saas/actions/runs/50855845052)（Linux、Windows-client 成功，Linux 明确执行 C08、2A 与 2B-1）。作者全量 44/44；六号独立定向复验（旧 C08 断言 1/1、新 2B-1 6/6、订单投影/权限/非法金额 2/2）通过，原回执查回与旧接口 503 符合预期。**未验**：Windows 实机、真实历史库升级/回退、真实支付、生产、正式 C09 前台；普通负载 14 次关闭未复现卡顿、6 次强制中断对照，历史卡顿不销项。
- **2B-2 / C09｜正式前台工作台（[#19](https://github.com/datongcfl/pms-saas/pull/19)）**：候选 [f0a75472](https://github.com/datongcfl/pms-saas/commit/f0a754726009ce2d5947d866c39023fddb6a080f)，合入 [e156ea90](https://github.com/datongcfl/pms-saas/commit/e156ea90a653fd15da1bcf3417090bc49a8410c6)，迁移 0014。CI [50926278612](https://github.com/datongcfl/pms-saas/actions/runs/50926278612) Linux 与 Windows-client 成功；作者全量 59/59（C09 11/11），六号对最终候选复验通过。**未验**：真 Windows 门店、原生 Windows 测试自然退场、物理打印、真实历史库迁账/试点；Linux 历史偶发关闭继续观察。
- **C10｜双客户三店独立总验收（[#20](https://github.com/datongcfl/pms-saas/pull/20)）**：候选 [4320c7f3](https://github.com/datongcfl/pms-saas/commit/4320c7f3a094e15ed3607a26c356a5bd9df6fc4f)，合入 [2cac27cd](https://github.com/datongcfl/pms-saas/commit/2cac27cd589a7b896d4a290a2b35565bff3b8737)，仍 0014；不改产品代码。CI [50938470032](https://github.com/datongcfl/pms-saas/actions/runs/50938470032) 全绿，Linux 与 Windows Server 2025 PostgreSQL 17 的 C10 各 12/12，零失败/取消/跳过；三店两晚外部实收 78,231 分，内部押金抵扣 29,000 分未重复入账；1700 分回滚、1000 分原号找回、故意多 1 分拒绝。**未验**：真实 Windows 门店及实体小票机、真实历史 SQLite、真实支付或生产；14 次正常关闭未复现卡顿、6 次强制中断对照。不作放行或 SLA 承诺。
- **B01｜门店自定义房价、钟点房与改价（[#21](https://github.com/datongcfl/pms-saas/pull/21)）**：候选 [c9dc7827](https://github.com/datongcfl/pms-saas/commit/c9dc782767551eaf826c4341060e3f54a6cba074)，合入 [c04ae7f9](https://github.com/datongcfl/pms-saas/commit/c04ae7f9cb510bf99970226b2ca5ba9a5f5edf4e)，迁移 0015。CI [50963037320](https://github.com/datongcfl/pms-saas/actions/runs/50963037320) 四个作业全绿，Linux 与 Windows B01 各 17/17；作者全量 88/88；六号独立复审 17/17。**未验**：真实门店 Windows、实体打印机、真实历史 SQLite、支付、生产和试点；B02–B09、S01+ 未启动。
- **B02｜在住变更、取消与未到（[#22](https://github.com/datongcfl/pms-saas/pull/22)）**：候选 [df77dd77](https://github.com/datongcfl/pms-saas/commit/df77dd7755b940873addb6b8ac7be7a9e687bed1)，合入 [6633453e](https://github.com/datongcfl/pms-saas/commit/6633453e8041386c6f9c7f53a7fa0ce71a145c3d)，迁移 0016。CI [51035997447](https://github.com/datongcfl/pms-saas/actions/runs/51035997447) 6/6 jobs success；Linux 历史 88/88 + B02 26/26 = 114/114，Windows B02 26/26，两平台零失败/取消/跳过。作者完整 B02 26/26；六号独立新增 6/6 + 追加 2/2。**未验**：真实门店 Windows 实机及实体小票机、真实历史 SQLite 实迁、真实支付、对客试点、生产部署；旧正常关闭卡顿保留跟踪；B03–B09、S01+、会员价/协议价、企业挂账仍待放行。
- **B03｜保洁派单、故障与维修（[#23](https://github.com/datongcfl/pms-saas/pull/23)）**：候选 [22bb3c61](https://github.com/datongcfl/pms-saas/commit/22bb3c61559cfa06adc25e8eb0c0231e969c4c4a)，合入 [4d8dd249](https://github.com/datongcfl/pms-saas/commit/4d8dd249599914ac3c6318b99cee5f2e01afbba1)，迁移 0017。CI [51697507687](https://github.com/datongcfl/pms-saas/actions/runs/51697507687) 8/8 success；Linux 88+26+13=127/127（0 失败/取消/跳过），Windows-client 28/28 等各套件通过。**未验**：真实门店 Windows 实机、实体打印、真实历史迁移、支付、生产。保留 B03 非阻断观察：既有台历待扫未来格禁用不由本批修复；日核对 unoccupied 不等于可售；稳定 ID 尾 8 位碰撞需扩展示安全编号；不将故障处理权限扩大到未批准岗位。
- **B04｜杂费、同日冲销与夜审后调账（[#24](https://github.com/datongcfl/pms-saas/pull/24)）**：候选 [7c834295](https://github.com/datongcfl/pms-saas/commit/7c8342951d2df2bb5ca85a060ca0ecaff41e05a2)，合入 [d72392c4](https://github.com/datongcfl/pms-saas/commit/d72392c4a5e522c37a0f1dada7d80a5293772c50)，迁移 0018。CI [51707205692](https://github.com/datongcfl/pms-saas/actions/runs/51707205692) 10/10 success；Linux 141/141，B04 Linux/Windows 各 14/14。**未验**：真实门店 Windows/实体打印、历史 SQLite 真迁移、支付、生产、容量；挂费新增当日整店历史金额聚合性能留待后续 M3/B06/S06 容量验证，实际贷项退款不在本批，快捷项非完整商品配置管理。店主裁定已退房可调减并标待退款，不自动退款。
- **B05｜交班、封班与新班（[#25](https://github.com/datongcfl/pms-saas/pull/25)）**：候选 [a8b66581](https://github.com/datongcfl/pms-saas/commit/a8b66581222c3ca63a2fe1b6e9f8f8e783ee307c)，合入 [c41d92a6](https://github.com/datongcfl/pms-saas/commit/c41d92a6b273de0b2abf5389e069461a23ef08ad)，迁移 0019。CI [51713332530](https://github.com/datongcfl/pms-saas/actions/runs/51713332530) 12/12 success；Linux 154/154，B05 Linux/Windows 各 13/13。**未验**：真实门店 Windows 实机、实体打印、真实历史库、资金、对客、生产；逐笔交班详情、未结项目/入住退房计数、导出、可辨识员工工号留待 B09/B06。**高流水班次/长期不开班时金额守卫扫描本窗口的容量 p95 待测**（见下方 B05 超时风险）。
- **B06｜经营日报、渠道回款核账与授权店汇总（[#26](https://github.com/datongcfl/pms-saas/pull/26)）**：候选 [19396ff6](https://github.com/datongcfl/pms-saas/commit/19396ff611feeb4e0763286853ce7d3c40e7cf6d)，合入 [148b4052](https://github.com/datongcfl/pms-saas/commit/148b4052fe01c84973fbaf9434cfb31b2f2c0c28)，迁移 0020。CI [51719271556](https://github.com/datongcfl/pms-saas/actions/runs/51719271556) 14/14 jobs success；Linux 165/165（历史 88 + B02 26 + B03 13 + B04 14 + B05 13 + B06 11），Windows 各套件通过。**未验**：真实门店 Windows/实体打印、真实历史库、真实资金/OTA、生产；平台负回款冲减与错凭据更正、Excel 导入批量核销、成本分摊及利润表、企业挂账、真实支付与 B07+ 均不在本批。B05 高流水观察保留（见下）。
- **B07｜同店实时通知与受控审批（[#27](https://github.com/datongcfl/pms-saas/pull/27)）**：候选经接手收尾为 [c66b6778](https://github.com/datongcfl/pms-saas/commit/c66b677897d1e56a7d55564ab6a6c3c8c83876a2)，合入 [a0a08229](https://github.com/datongcfl/pms-saas/commit/a0a08229640c76c63f5cf66ec15138d789267574)，迁移 0021。CI [51760682374](https://github.com/datongcfl/pms-saas/actions/runs/51760682374) 16/16 作业成功；接手后独立静态复审通过（无必须修改项），独立运行复核 TAP 1..10、tests 13、pass 13、fail 0，110.4s，证据扫描通过。相对 a1280437 只改测试（新增 `worker.test.mjs` 覆盖独立 Worker，其余用例恢复 stopWorker 以免与 noWrite 整库快照竞态）。保留非阻断观察：审批确认可能因申请人并发刷新撞锁返回可重试 409；housekeeping 会收到不在其投影中的变化刷新提示（帧无金额/住客）。**未验**：真实门店 Windows/实体打印、真实历史 SQLite 迁移、真实支付/OTA/渠道、生产、长期连接容量、B05 高流水。
- **主线 push CI**：各合并提交的 push run 均 success：`50921667985`、`50931764424`、`50942754086`、`50985400078`、`51044802346`、`51703619849`、`51711260358`、`51716573313`、`51723518682`（依次对应 #18–#26）。#27 合入 `a0a08229` 后的 push run [51765869238](https://github.com/datongcfl/pms-saas/actions/runs/51765869238) 16 个作业约 2 秒内未启动即 failure；GitHub 注解为 “The job was not started because recent account payments have failed or your spending limit needs to be increased…”。这不是测试失败，但也不能记为通过；`a0a08229` 尚无成功的主线 push CI 证据，须修复 GitHub 账单/花费上限后重跑。

**原 0021 B05 超时记录（当时未销项；0022 修复与证据见下文 #29）**：B05 合入后的 B06/B07 高流水观察中（共享 Linux 环境，两实例、40 间房、250 笔各 1 分），0020 的“先收后开班”班次预览出现超时 503 两次建库均复现，最后一轮 A/B/A=200/200/503；0019 同路径 A/B/A 均 200，但 0019 已开班 50 笔真实收款后班次预览亦 503。相关旧聚合、表、RLS 未变，既有 1500ms `statement_timeout` 未调大；当时未定版本归因，须独立处理班次查询性能及超时误报，2000 笔未验，真实门店试点前必须处理并复验。此段记录的是 #29 修复前的结果。

**共同未验边界**：真实门店 Windows 实机、实体小票机/物理打印、真实历史 SQLite 迁移与回退、真实支付、真实 OTA/渠道、真实资金、生产部署、对客试点和正式容量/SLA 均未验（各 PR 另有说明）。托管 Linux/Windows CI 不等于门店实机；截图/证据为合成数据，不做 OCR 承诺。

## 0022–0024 主线交接（#28–#47）

每行链接到候选提交、实际合并提交和两次不同的 `Cloud C01` 工作流（PR / push）。「失败」是 GitHub 记录的结论，包括作业未能启动，不等同于业务断言失败。末列是该 PR 的审查或交接原记录。本表不把工程维护当成营业功能。

| 已合并 PR 和范围 | 候选 → 合并 | PR CI / 合并后 push CI | 审查或交接 |
| --- | --- | --- | --- |
| [#28](https://github.com/datongcfl/pms-saas/pull/28) 文档｜旧验收索引（0021） | [2c4295ed](https://github.com/datongcfl/pms-saas/commit/2c4295edce568e84c09345c053fd16a48e0bd1f8) → [87d5d89d](https://github.com/datongcfl/pms-saas/commit/87d5d89debddcf9e6cd088375082ad1ef8f83fe4) | [失败 51766555827](https://github.com/datongcfl/pms-saas/actions/runs/51766555827) / [失败 51807703872](https://github.com/datongcfl/pms-saas/actions/runs/51807703872) | [记录](https://github.com/datongcfl/pms-saas/pull/28#issuecomment-8069985533) |
| [#29](https://github.com/datongcfl/pms-saas/pull/29) B05｜高流水班次预览（0022） | [52c7651a](https://github.com/datongcfl/pms-saas/commit/52c7651a4f25f765ac61d3a51e13d3963ce19a11) → [347731a9](https://github.com/datongcfl/pms-saas/commit/347731a95218f63a064a66fb1cf55e5f8a63684d) | [失败 51770080540](https://github.com/datongcfl/pms-saas/actions/runs/51770080540) / [失败 51808546896](https://github.com/datongcfl/pms-saas/actions/runs/51808546896) | [记录](https://github.com/datongcfl/pms-saas/pull/29#issuecomment-8070121930) |
| [#30](https://github.com/datongcfl/pms-saas/pull/30) B08｜附件、反馈、打印及报表导出（0023） | [7087cc38](https://github.com/datongcfl/pms-saas/commit/7087cc38b5835e4e290c8835c11d22450ae87010) → [8720501e](https://github.com/datongcfl/pms-saas/commit/8720501e0fe39782941193951f57bd757ed0f5af) | [失败 51836917592](https://github.com/datongcfl/pms-saas/actions/runs/51836917592) / [失败 51839984442](https://github.com/datongcfl/pms-saas/actions/runs/51839984442) | [记录](https://github.com/datongcfl/pms-saas/pull/30#issuecomment-8075154333) |
| [#31](https://github.com/datongcfl/pms-saas/pull/31) B09｜按岗页面、未决反馈与交班明细 | [0f70e57a](https://github.com/datongcfl/pms-saas/commit/0f70e57a1815098f0cc8f7cc69903356479b2972) → [3453e3d4](https://github.com/datongcfl/pms-saas/commit/3453e3d420b1d008946e259c689722fb3c6a4c91) | [失败 51847866674](https://github.com/datongcfl/pms-saas/actions/runs/51847866674) / [失败 51849239529](https://github.com/datongcfl/pms-saas/actions/runs/51849239529) | [记录](https://github.com/datongcfl/pms-saas/pull/31#issuecomment-8076625504) |
| [#32](https://github.com/datongcfl/pms-saas/pull/32) B10-1｜工作台壳体与概览 | [818a9689](https://github.com/datongcfl/pms-saas/commit/818a96892266cc240dc709c8eb0e83422136c138) → [0e665590](https://github.com/datongcfl/pms-saas/commit/0e6655908228c3bd192ad10c0a4666dac69bfcf4) | [失败 51852369498](https://github.com/datongcfl/pms-saas/actions/runs/51852369498) / [失败 51856810221](https://github.com/datongcfl/pms-saas/actions/runs/51856810221) | [记录](https://github.com/datongcfl/pms-saas/pull/32#issuecomment-8077829944) |
| [#34](https://github.com/datongcfl/pms-saas/pull/34) B10-2｜房卡、排房、预订与 80mm 打印视图 | [b5d975c9](https://github.com/datongcfl/pms-saas/commit/b5d975c9811ace2af8ab787cd33123cbae4c0819) → [988eaffe](https://github.com/datongcfl/pms-saas/commit/988eaffe9cb0748af2ef2ea2dafd6009a5c6c15d) | [通过 51862780590](https://github.com/datongcfl/pms-saas/actions/runs/51862780590) / [通过 51865690019](https://github.com/datongcfl/pms-saas/actions/runs/51865690019) | [记录](https://github.com/datongcfl/pms-saas/pull/34#issuecomment-8079260915) |
| [#35](https://github.com/datongcfl/pms-saas/pull/35) 工程｜CI 并发、Dependabot、说明 | [53cd040e](https://github.com/datongcfl/pms-saas/commit/53cd040ee99768d22100ce6708f3f8db7d81deb4) → [0632f1aa](https://github.com/datongcfl/pms-saas/commit/0632f1aa42f9a8462eb25ac734e9e4a223476b0a) | [通过 51868063225](https://github.com/datongcfl/pms-saas/actions/runs/51868063225) / [通过 51869660499](https://github.com/datongcfl/pms-saas/actions/runs/51869660499) | [记录](https://github.com/datongcfl/pms-saas/pull/35#issuecomment-8079941311) |
| [#36](https://github.com/datongcfl/pms-saas/pull/36) 工程｜Agent 交接、许可元数据 | [bd84f9b6](https://github.com/datongcfl/pms-saas/commit/bd84f9b614aed661f97e71a0950db9cf339fc708) → [96bc8952](https://github.com/datongcfl/pms-saas/commit/96bc8952f2a5ffc9d9e799486a4e20c5b30bb914) | [通过 51865788743](https://github.com/datongcfl/pms-saas/actions/runs/51865788743) / [通过 51867943584](https://github.com/datongcfl/pms-saas/actions/runs/51867943584) | [记录](https://github.com/datongcfl/pms-saas/pull/36#issuecomment-8079629406) |
| [#37](https://github.com/datongcfl/pms-saas/pull/37) B10-3｜业务面板、登录页与四岗三宽 | [9839ebe2](https://github.com/datongcfl/pms-saas/commit/9839ebe2e5b592900a6c313cb05b312996e5cefe) → [1e13f4d6](https://github.com/datongcfl/pms-saas/commit/1e13f4d6ea049d071444624a6e098ec7812bb657) | [通过 51871049856](https://github.com/datongcfl/pms-saas/actions/runs/51871049856) / [失败 51873632376](https://github.com/datongcfl/pms-saas/actions/runs/51873632376) | [记录](https://github.com/datongcfl/pms-saas/pull/37#issuecomment-8080609384) |
| [#42](https://github.com/datongcfl/pms-saas/pull/42) 收尾一｜非空升级与两客三店回归（测试） | [108abe78](https://github.com/datongcfl/pms-saas/commit/108abe783a97c3a0b63b983043858763783e9ced) → [e8921dfe](https://github.com/datongcfl/pms-saas/commit/e8921dfeebbe1b88a0e83760c9f0e35d3117f22d) | [通过 51879853439](https://github.com/datongcfl/pms-saas/actions/runs/51879853439) / [通过 51883088451](https://github.com/datongcfl/pms-saas/actions/runs/51883088451) | [记录](https://github.com/datongcfl/pms-saas/pull/42#issuecomment-8082307501) |
| [#43](https://github.com/datongcfl/pms-saas/pull/43) 收尾二之一｜待退款、台历与经营统计 | [f682c485](https://github.com/datongcfl/pms-saas/commit/f682c485ac0d7651eae11e3dd4c13d6f929f0668) → [73c7e68c](https://github.com/datongcfl/pms-saas/commit/73c7e68c0325d09f98fc9354204ed971c04d7c0c) | [通过 51887438845](https://github.com/datongcfl/pms-saas/actions/runs/51887438845) / [通过 51889626039](https://github.com/datongcfl/pms-saas/actions/runs/51889626039) | [记录](https://github.com/datongcfl/pms-saas/pull/43#issuecomment-8083371616) |
| [#44](https://github.com/datongcfl/pms-saas/pull/44) 收尾二之二｜POS、转账与旧流水（0024） | [a78ddbdc](https://github.com/datongcfl/pms-saas/commit/a78ddbdced94749ed0745daa36b3ef3d348165ae) → [44e74cbf](https://github.com/datongcfl/pms-saas/commit/44e74cbf4848cf0e1df60d5899984774f5e94edf) | [通过 51891883653](https://github.com/datongcfl/pms-saas/actions/runs/51891883653) / [通过 51894165872](https://github.com/datongcfl/pms-saas/actions/runs/51894165872) | [记录](https://github.com/datongcfl/pms-saas/pull/44#issuecomment-8084104198) |
| [#45](https://github.com/datongcfl/pms-saas/pull/45) 专项 2｜100 条未结清、批读与单快照 | [2525f34a](https://github.com/datongcfl/pms-saas/commit/2525f34aeca381a8499dd0efdd149718bcf3422e) → [6a4ae5b9](https://github.com/datongcfl/pms-saas/commit/6a4ae5b9df545d28482e8e74445ca3282c41d5e5) | [通过 51897475901](https://github.com/datongcfl/pms-saas/actions/runs/51897475901) / [失败 51902190954](https://github.com/datongcfl/pms-saas/actions/runs/51902190954) | [记录](https://github.com/datongcfl/pms-saas/pull/45#issuecomment-8085416993) |
| [#46](https://github.com/datongcfl/pms-saas/pull/46) 专项 1｜审批锁及偶发诊断 | [3f7ab821](https://github.com/datongcfl/pms-saas/commit/3f7ab8210c66b23703e6eefa5e903c76530e8309) → [8600d44b](https://github.com/datongcfl/pms-saas/commit/8600d44b0bc0c7ff814f3d9d31110c484df67b47) | [通过 51898053752](https://github.com/datongcfl/pms-saas/actions/runs/51898053752) / [失败 51902116790](https://github.com/datongcfl/pms-saas/actions/runs/51902116790) | [记录](https://github.com/datongcfl/pms-saas/pull/46#issuecomment-8085400656) |
| [#47](https://github.com/datongcfl/pms-saas/pull/47) 组合回归｜精确匹配双标题（仅测试） | [6332af1e](https://github.com/datongcfl/pms-saas/commit/6332af1eab35e7ab96826e2460b5b454d94344d5) → [07a8801e](https://github.com/datongcfl/pms-saas/commit/07a8801efe64888d5f33bbe9dcf939e035b50471) | [通过 51906570084](https://github.com/datongcfl/pms-saas/actions/runs/51906570084) / [通过 51912951833](https://github.com/datongcfl/pms-saas/actions/runs/51912951833) | [记录](https://github.com/datongcfl/pms-saas/pull/47#issuecomment-8087194569) |

#33（esbuild）、#38（依赖集合）、#39（TypeScript）、#40（Node 类型）、#41（Vite）在核对时均为打开的依赖更新，并非已合并的 B 系列功能。对应 [#33](https://github.com/datongcfl/pms-saas/pull/33)、[#38](https://github.com/datongcfl/pms-saas/pull/38)、[#39](https://github.com/datongcfl/pms-saas/pull/39)、[#40](https://github.com/datongcfl/pms-saas/pull/40)、[#41](https://github.com/datongcfl/pms-saas/pull/41)；不把其临时合并测试 SHA 列作主线提交。

### 如何解释这些证据

- **#28–32**：当时托管 Actions 计费受限，以各 PR 的实际独审、本机记录和店主裁定为准，而非托管全绿。#28 只补旧证据，不增加产品覆盖。[#29 Linux 独立复跑](https://github.com/datongcfl/pms-saas/pull/29#issuecomment-8070146508) 180/180，[Windows 开发机复跑](https://github.com/datongcfl/pms-saas/pull/29#issuecomment-8069466352) 21 步 154/154；250 笔走正式接口，补到 2,000 笔用合成夹具衡量读取，不能写成 2,000 次真实入账。[班次预览旧 503 与修后 200](B05-shift-preview-performance.md) 已核实，不是全店性能承诺。#30 B08 增加受权反馈/附件、Excel 与下载票；#31 B09 联调班次详情、未结清和未决反馈，处理切岗、退出和导出异常。
- **B10 与收尾**：[#32/#34/#37 三段 UI](B10-workbench-ui.md) 分别是布局与导航、房卡与台历/小票、业务面板/登录页，覆盖四岗及三档宽度。[#42 第一批](B10-followup-batch1-regression.md) 补 0022→0023 含既有账目的升级与旧进程停写、0023 两客三店两晚，不是生产库迁移；[#43 第二批 2-1](B10-followup-batch2-business.md) 纳入已退房待退差额、待扫不假占未来房晚、经营统计刷新；[#44 第二批 2-2](B10-followup-batch2-payment-methods.md) 新流水区分 POS 与银行卡转账，旧 `card` 原样保留、不猜渠道。
- **#45 未结清容量**：[验收评论](https://github.com/datongcfl/pms-saas/pull/45#issuecomment-8085409861)及[读模型说明](B10-followup-capacity.md)。合成 0/1/10/100/102 条、混合在住/待退款和纯 100 在住，保持原 100 条展示上限、准确的总数/金额/排序与单事务快照。含鉴权和事务的实际 SQL 调用：混合 100 条 1358→24；纯 100 在住 1415→24。无逐单客账读取；99 间实务规模与 100 在住压力对照是两类样本，5 次样本 p95 不等于生产 SLA。
- **#46 审批锁**：先于 #45 合入。[专项诊断与对照](B10-followup-flaky-diagnostics.md)区分合法读取和真正的排他操作。合法读取与审批重叠，旧版 409、修后 200；真正排他仍应拒绝，原操作号不重复入账。此结果不是两次历史现场超时的结论。
- **#47 双标题**：#45 与 #46 各自的候选 CI 通过，但组合后 [Windows 作业](https://github.com/datongcfl/pms-saas/actions/runs/51902190954/job/160471742791) 的宽泛匹配同时找到两个合法标题。仅改 B09 浏览器用例，分别匹配房间标题、原单区域和订单 ID；未改产品、未放宽超时、未删断言。随后[同一合并主线](https://github.com/datongcfl/pms-saas/actions/runs/51912951833)的 Linux、Windows 均通过。

## 第三批封存

| 项目 | 独立终审的候选 → 合并提交 | 候选 CI / 合并后主线 CI | 主线用例 |
| --- | --- | --- | --- |
| [#48](https://github.com/datongcfl/pms-saas/pull/48)｜每日余房与待排、门店建档、打印及断网应急空表（0024） | [e7514609](https://github.com/datongcfl/pms-saas/pull/48#issuecomment-8089159426) → [acdcc2ad](https://github.com/datongcfl/pms-saas/pull/48#issuecomment-8089161963) | [51922348266](https://github.com/datongcfl/pms-saas/actions/runs/51922348266) / [51924847710](https://github.com/datongcfl/pms-saas/actions/runs/51924847710)，各 18/18 | Linux 212/212；Windows 181/181 |
| [#49](https://github.com/datongcfl/pms-saas/pull/49)｜人工登记开票及授权更正（0025） | [b38d6c75](https://github.com/datongcfl/pms-saas/pull/49#issuecomment-8092133453) → [c3438d56](https://github.com/datongcfl/pms-saas/pull/49#issuecomment-8092148067) | [51936228198](https://github.com/datongcfl/pms-saas/actions/runs/51936228198) / [51942913280](https://github.com/datongcfl/pms-saas/actions/runs/51942913280)，最终各 18/18 | Linux 215/215；Windows 184/184，无失败、取消、跳过 |

- **#48**：100/102 条未结清名单在合成环境通过容量回归；80mm、58mm、A4 打印文件分别 2、2、3 页，末页金额 ¥0.52。原始 PDF、截图及离线空表在临时目录验证后清理，证据包保留经扫描的文字摘要和哈希，不是实体出纸或完整中文视觉验收。
- **#49**：两平台 B08 作业各 29/29，其中发票 3/3：0024→0025 含原单升级、路由测试夹具、真实浏览器办理与授权更正。原号查回不重复写，发票记录不改财务流水；这不是对接税务平台。合并主线文字证据包 ID：Linux 17910806105、Windows 17910825627。
- **保留未验**：#49 候选的旧 Windows B03 首轮 12/13，浏览器导航连接失败，同一候选重跑 13/13（[原始记录](https://github.com/datongcfl/pms-saas/pull/49#issuecomment-8091322664)）；不宣称历史偶发连接或容量超时根因已修。实体酒店 Windows、真实热敏走纸切纸、真实支付、历史生产库与对客试点仍未验。第三批封存只对应表列范围，不代表后续 S 系列通过。

## 第四批：S01 封存，S02 开工

- [S01 客户生命周期与订阅权益](S01-service-lifecycle.md)（A15、0026）：[#50 独立终审通过](https://github.com/datongcfl/pms-saas/pull/50#issuecomment-8093316256)，候选 `8cada9261cb4a6f2342a8118b1ce5f7875e87be2`，[合入主线](https://github.com/datongcfl/pms-saas/pull/50#issuecomment-8093338455) `844f269af418f9b7dbc141dcb01007af56a50c24`；两者文件树均为 `63f914bea8cbd10dc47073160eb1930b81efa4ab`。
- [候选 CI](https://github.com/datongcfl/pms-saas/actions/runs/51946787001) 和[合并后主线 CI](https://github.com/datongcfl/pms-saas/actions/runs/51949792551)均首轮 20/20。主线 Linux 230/230、Windows 199/199，无失败、取消或跳过；两平台 S01 均 15/15，使用隔离 PostgreSQL 17、Chromium 145（三宽 1440/1024/390），含实际 0025→0026 升级。主线文字证据包：Linux 17911739450、Windows 17912921175。
- **S01 三项非阻塞观察继续保留**：① 订阅和变更台账已启用行级安全，但没有强制表所有者执行（FORCE RLS），可再为平台操作员插入路径增加对称检查；② 门店服务状态读取未列入 pureScopedReads，可能争用会话锁；③ 客户名称为快照，尚无改名入口，不能据此承诺改名后同步。以上均未作为 S02 已修项。
- **S02**：基于上述主线开展客服授权及访问审计（A01、A13），独立验收和合并记录待补。真实酒店 Windows、实体出纸、真实支付、历史生产库及试点继续未验；历史偶发项与其他批次未验边界不因本次合并销项。

<a id="s02-sealed"></a>

## 第四批：S02 封存，S03 开工

- **验收对象**：[S02 客服授权与审计](S02-support-access.md)，数据库 0027，A01、A13。仅当前门店的管理员可具名授权及撤销。客服凭有效授权仅能读本店最小运行诊断；无授权不能读诊断、账务或住客资料。
- **版本**：[#51 Muse 终审](https://github.com/datongcfl/pms-saas/pull/51#issuecomment-8094660441) 候选 `150ad116ab22f4f1aff3759cc88f1b6b91d49db4`，[实际合入](https://github.com/datongcfl/pms-saas/pull/51#issuecomment-8094679505) `6a8c886af353b450c0ecd4fbfa529e2a2e3c1fc9`，两者树均为 `18b242140e06fb12452c98e03a917b002b179eb8`。
- **候选检查**：[Cloud C01](https://github.com/datongcfl/pms-saas/actions/runs/51952955592) 首轮 21/22。旧 [Windows B05](https://github.com/datongcfl/pms-saas/actions/runs/51952955592/job/160628735160) 在测试准备阶段首次打开激活页报 `net::ERR_CONNECTION_FAILED`（14/15）；[同 SHA 仅重跑该项](https://github.com/datongcfl/pms-saas/actions/runs/51952955592/job/160634285852) 15/15，最终 22/22。未改代码、断言或超时，偶发原因未定，继续观察。[CodeQL](https://github.com/datongcfl/pms-saas/actions/runs/51952951706) 三项通过（Muse 核实），[Handoff](https://github.com/datongcfl/pms-saas/actions/runs/51952955573) 通过。
- **合并后验收**：[main push](https://github.com/datongcfl/pms-saas/actions/runs/51957297107) 首轮 22/22；Linux 242/242，Windows 211/211，失败、取消、跳过均为 0。两平台各自 S02 12/12，含临时 PostgreSQL 17、双 API、真实 Chromium 145（1440/1024/390）、撤权/到期/页面清屏，迟到响应不能恢复旧诊断；已成功请求回执和非空 0026→0027 升级。文本证据：Linux `17915946538`，Windows `17915347213`。
- **Muse 非阻断观察**：① 将客服 schema 纳入角色自检、对授权及审计表强制执行 RLS、诊断查询后显式清除事务内授权上下文，待纵深防御评估；② 三个店端只读接口沿用排他会话锁，低频访问可用，并发压力下是否改共享锁待评估。上述仅是观察，不计为修复。S01 三项及历史偶发项继续保留。
- **S03**：已满足 B09、S02 前置，从上述主线开始；按 V1.0 逐项验证 27 个工具、应用间审批隔离、撤权、只读限制及写命令重放，尚未验收，不启用 S04–S06 或第五批。托管 Windows 与临时库不代替实体酒店终端、热敏走纸、真实支付、历史生产库及对客试点。


<a id="s03-sealed"></a>

## 第四批：S03 封存，S04 开工

- **验收对象**：[S03 门店应用授权、REST 与 MCP](S03-open-api-and-mcp.md)，数据库 0028，A01、A05、A13。两项迁移：最小房态投影 `list_rooms`、逐笔管理员批准后由独立应用身份执行的 `assign_room`；其余 25 项明确禁用。员工排房原权限不变，未开放真实模型或外部平台。
- **版本**：[#52 Muse 终审](https://github.com/datongcfl/pms-saas/pull/52#issuecomment-8095596200)候选 `ad1533bc37499ca4a4bf2f91bd6b5fd8527ded7f`，[实际合入](https://github.com/datongcfl/pms-saas/pull/52#issuecomment-8095618104) `de847a374e8c06c1e29c24a4e6008c3045449ed1`；两者树一致 `001c4df2fe7eb8be0567aa7af60e7ac637d56d15`。
- **候选检查**：[Cloud C01](https://github.com/datongcfl/pms-saas/actions/runs/51960643280)首轮 24/24，两平台 S03 各 14/14，候选文字证据 Linux `17917271191` / Windows `17916569617`。[CodeQL](https://github.com/datongcfl/pms-saas/actions/runs/51960639622)三项通过（Muse 核实），[Handoff](https://github.com/datongcfl/pms-saas/actions/runs/51960643220)通过。
- **合并后验收**：[main push](https://github.com/datongcfl/pms-saas/actions/runs/51962711594)首轮 23/24，旧 [Windows B08](https://github.com/datongcfl/pms-saas/actions/runs/51962711594/job/160659396262)截图用例首次打开页面报 `page.goto net::ERR_CONNECTION_FAILED`（当次 13/14）；[仅重跑原 SHA 失败作业](https://github.com/datongcfl/pms-saas/actions/runs/51962711594/job/160664911600)整组 29/29，最终 24/24。按实际 TAP 汇总 Linux 256/256，Windows 225/225；不以跨平台相加作为独立用例数，不销项历史偶发根因。两平台 S03 各 14/14，临时 PostgreSQL 17、双 API、真实 Chromium 三宽、旧进程写保护及非空 0027→0028 升级；主线文字证据 Linux `17917284866` / Windows `17917558682`。
- **Muse 非阻断观察**：① 管理员授权和审批列表按 UUID 正向分页，键名 nextBefore；后续评估按时间倒序以优先展示新申请。② 两个管理员只读列表仍沿用排他会话锁，低频使用可用，并发时评估共享锁。S03 不提供单笔驳回/取消；不批准不执行，可撤销整个应用。S03 已将 pms_support、pms_integration 纳入非所有者角色自检；其余 S01/S02 观察不因本次合并一律销项。
- **S04**：依赖 S03 已满足，仅启动 A10、A13 模型治理；只使用本地合成模拟服务，不接第三方真实模型、不外发真实资料。尚未验收；S05、S06、第五批不启动。实体酒店 Windows、实体热敏出纸与完整中文视觉、真实支付、真实生产历史库、真实外部 MCP 客户端及试点继续未验/未放行；旧连接/关闭偶发原因继续观察。

<a id="s04-sealed"></a>

## 第四批：S04 封存，S05 开工

- **验收对象**：[S04 AI 管家与模型治理](S04-ai-governance.md)，数据库 0029，A10、A13。遵循店主裁定，本店当前管理员配置启停及额度，合法本店当前前台、经理和管理员可使用固定操作指导，清扫岗禁用；模型仅回环合成模拟，不接真实外部模型、真实密钥托管或真实工具执行。人工查看当前房态不发送给模型；未知请求按原号核对，不无感重发。
- **版本**：[#53 Muse 独立终审](https://github.com/datongcfl/pms-saas/pull/53#issuecomment-8103965899)候选 `62af8a7e064bcc1bfc17fd268b96ac13cae110b9`，[实际合入](https://github.com/datongcfl/pms-saas/pull/53#issuecomment-8103984475) `24475804efb5c3b3f807488d15dffbd0de180a99`；两者树一致 `63d978988316c0333771619bed873c51b74d305a`。
- **候选检查**：[Cloud C01](https://github.com/datongcfl/pms-saas/actions/runs/51968064609)首轮 25/26，旧 [Linux B08 作业](https://github.com/datongcfl/pms-saas/actions/runs/51968064609/job/160676363413)内 B09 未结清列表切店 DOM 断言失败（`overview-capacity.test.mjs:214`，本应显示甲二的一条订单，立即读取为空；页面处于数据复核状态）。该测试固定 0024，S04 未挂载；具体刷新触发原因未确认。[仅重跑原 SHA 失败作业](https://github.com/datongcfl/pms-saas/actions/runs/51968064609/job/160681145250) 29/29，最终 26/26，未改产品、测试或超时。Linux 275/275、Windows 244/244；两平台 S04 各 19/19，候选扫描文字证据 Linux `17919634007` / Windows `17919438874`。[CodeQL](https://github.com/datongcfl/pms-saas/actions/runs/51968062886)三项通过（Muse 核实），[Handoff](https://github.com/datongcfl/pms-saas/actions/runs/51968064596)通过。
- **合并后验收**：[main push](https://github.com/datongcfl/pms-saas/actions/runs/52012937377)首轮 26/26；按全部实际 TAP 日志汇总 Linux 275/275、Windows 244/244，失败、取消、跳过均为 0。两平台 S04 各 19/19（12 项非浏览器、7 项真实 Chromium），包含临时 PostgreSQL 17、三宽、共享 HTTPS 同源双 API、脱敏固定指导、合法岗位、断网原号恢复、后台停用、撤权及非空 0028→0029 升级；主线扫描文字证据 Linux `17937018577` / Windows `17936179482`。跨平台有重复覆盖，不能相加作独立用例数，亦不据此销项历史偶发根因。
- **Muse 非阻断观察**：① S04 的三个纯读状态接口及此前 S01–S03 的只读项仍需评估统一纳入共享会话锁的范围，避免与 B07 审批理论撞锁；② Vite 前端单包 502.37 kB 提示，S06 可按需评估拆分。均不计作已修；此前未闭合风险继续保留。
- **S05 开工时的历史记录**：直接前置 B08、S02 已满足，按 V1.0 A14、A15 从 0029 基线开展单店备份、还原与客户退出，合成隔离验证单店数据库及附件一致性、凭据及撤权不复活、其他门店正常营业、失败保持旧版或暂停目标店、退出先导出确认再进入保留流程，尚未验收。S06 待 S05，未启动；第五批未获放行。真实门店 Windows、实体热敏出纸与完整中文视觉、真实支付、历史生产库、真实外部模型/密钥托管/MCP、实际生产还原和退出、对客试点继续未验/未授权。

<a id="s05-sealed"></a>

## S05 单店恢复与退出准备已合并

[PR #54 终审](https://github.com/datongcfl/pms-saas/pull/54#issuecomment-8108813742)对应候选 `98b2e2a5640940f255891f4fb8081f5f32d72495`，合并为 [88cab89](https://github.com/datongcfl/pms-saas/commit/88cab8986e113c0887ac2a8a4b7d7d1b58cdf84a)，迁移 0030。直接前置 B08、S02。按 A14、A15 在隔离环境验证本店归档与附件、授权核验、恢复演练及退出准备。未执行生产切换或真实客户数据删除。

- [首轮](https://github.com/datongcfl/pms-saas/pull/54#issuecomment-8108111058) 26/28。Linux S05 使用的容器桥接地址不符合回环限制，改在原生回环 PG17 复验。Windows B10 旧库 KPI 等待失败继续观察。
- [复验](https://github.com/datongcfl/pms-saas/actions/runs/52035399226)和[合并后 CI](https://github.com/datongcfl/pms-saas/actions/runs/52038988797)均为 28/28。不能用此记录证明独立 desk 候选、实体酒店设备、真实支付或对客试点已经通过。
- [S06 #55](https://github.com/datongcfl/pms-saas/pull/55) 在审。验收目标包括 A11、A13、A14、A15。维护状态、目标店写入保护及跨店隔离需在最终组合提交上复验。

## 门店工作台候选的证据归属

[产品映射](product-map.md)区分接通接口与实际跑过的路径。[首批候选](https://github.com/datongcfl/pms-saas/commit/0f221a463624da35538f24b9a45d1ad9e9a08ed5)在 Windows 开发机的 PostgreSQL 16 和双 API 上完成 43 个契约及 3 个屏宽的浏览器验证。后续构建的新增反馈、交接、版本和集成检查单独记录在各次 PR 中。合并前记录按当时提交保留，主线合并结果见下节。试用切换按[交付说明](delivery.md)单独决定。

<a id="desk-001-sealed"></a>

## 门店工作台 001（#57）已合并主线

- **版本与范围**：[PR #57 复审意见](https://github.com/datongcfl/pms-saas/pull/57#issuecomment-8301874639)与[合入确认](https://github.com/datongcfl/pms-saas/pull/57#issuecomment-8301888989)对应候选 `8ba169dab33775524cac9df6e5ae5f0cd5033e5f`（Tree `1211b1418ac01941d4c2c68d4893ea9c01b8c2b4`），合并提交 [`dd3628a9`](https://github.com/datongcfl/pms-saas/commit/dd3628a95d3190e53fdfb3c48e910bf4bb0d0f56)，基线为 `88cab8986e113c0887ac2a8a4b7d7d1b58cdf84a`（S05 #54），数据库保持 `0030`（无新增迁移）。统一 `apps/web/desk` 默认入口并保留 `compat` 回放与平台/客服独立入口；未修改 V1.0/V1.1 原文。
- **候选历史失败与终轮检查**：
  - 首轮 `365a3f1` [Cloud C01 52636574862](https://github.com/datongcfl/pms-saas/actions/runs/52636574862) 为 25/29（发票更正超时、Windows B01 首次连接失败，汇总正确拦截）。
  - 中间提交 `6e2b8226` [Cloud C01 53219841075](https://github.com/datongcfl/pms-saas/actions/runs/53219841075) 首轮在 Windows 兼容收据提取出现 `pdftotext ETIMEDOUT`，同提交重跑通过；随后 `8ba169da` 补齐 desk 实际 PDF 隔离与跨页回归。
  - 最终候选 `8ba169d`：`Cloud C01` [53259363290](https://github.com/datongcfl/pms-saas/actions/runs/53259363290) 首轮（`run_attempt: 1`）29/29 通过，`CodeQL` [53259359368](https://github.com/datongcfl/pms-saas/actions/runs/53259359368) 通过，`Agent Handoff Labels` [53259363244](https://github.com/datongcfl/pms-saas/actions/runs/53259363244) 通过。
- **合并后主线 CI**：`Cloud C01` [53266923575](https://github.com/datongcfl/pms-saas/actions/runs/53266923575)（`run_attempt: 1`）29/29 通过，`CodeQL` [53266922544](https://github.com/datongcfl/pms-saas/actions/runs/53266922544)（2/2）通过。实核 B08/desk 原始 TAP 日志：[linux-b08](https://github.com/datongcfl/pms-saas/actions/runs/53266923575/job/164958411167) 与 [windows-b08](https://github.com/datongcfl/pms-saas/actions/runs/53266923575/job/164958410878) 均检出 `dd3628a`，各自 48/48（`desk` 17/17、`B08` 14/14、`B09` 4/4、`B10` 8/8、发票 5/5；零失败/取消/跳过/待办），两端均实证 desk 80mm / 58mm / A4 长账单 PDF（2 / 2 / 3 页，末笔 `0.52` 唯一）。本记录不引用未逐作业汇总的跨作业总计。
- **保留观察与未验边界**：本次合并仅代表代码进入主线，**不代表更新冻结试用版、S06 容量签收或放行对客试点**。同账号复审评论不构成第二账号 GitHub 原生批准；历史初始连接失败与超时根因仍未销项。`/shifts/orders` 递归历史查询与 30 天匿名房务分批探测（开发抽测 2.11–2.67 秒）须在 S06 15 分钟混合并发下专项复测。实体酒店 Windows、热敏打印机实际出纸、真实支付、历史生产 SQLite 迁移与真实试点仍未验/未授权。
- **关联 PR**：[#56](https://github.com/datongcfl/pms-saas/pull/56) 已按 `apps/web/desk` 单一门店 UI 路线关闭（[关闭说明](https://github.com/datongcfl/pms-saas/pull/56#issuecomment-8302318654)，保留分支 `ui/align-pms1-workbench`）；[#55（S06 / 0031）](https://github.com/datongcfl/pms-saas/pull/55) 须基于 `dd3628a` rebase、修复 CodeQL 告警 [160990730389](https://github.com/datongcfl/pms-saas/runs/160990730389)、保留 `linux-s06`/`windows-s06` 并纳入 `linux` 汇总，且在 `desk` 入口复验。

