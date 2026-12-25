# 任务和验收索引

以《PMS SaaS V1.0》原文对应的直接依赖与验收段为准。[V1.1 规划变更](PMS-SaaS-V1.1-roadmap.md) 只调整该文件明确列出的子项及放行节点，原父任务与验收仍保留。此索引不授予越过依赖的权限。记录必须绑定已合并 SHA、PR 与 CI；未独立复审、未验或未完成的内容不记为通过。本页新增合并记录截至主线 [`a0a0822`](https://github.com/datongcfl/pms-saas/commit/a0a08229640c76c63f5cf66ec15138d789267574)（2026-12-25，迁移 0021）。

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

**B05 超时风险（保留，未销项）**：B05 合入后的 B06/B07 高流水观察中（共享 Linux 环境，两实例、40 间房、250 笔各 1 分），0020 的“先收后开班”班次预览出现超时 503 两次建库均复现，最后一轮 A/B/A=200/200/503；0019 同路径 A/B/A 均 200，但 0019 已开班 50 笔真实收款后班次预览亦 503。相关旧聚合、表、RLS 未变，既有 1500ms `statement_timeout` 未调大；当时未定版本归因，须独立处理班次查询性能及超时误报，2000 笔未验，真实门店试点前必须处理并复验。本索引不把该风险记为已通过或已修复。

**共同未验边界**：真实门店 Windows 实机、实体小票机/物理打印、真实历史 SQLite 迁移与回退、真实支付、真实 OTA/渠道、真实资金、生产部署、对客试点和正式容量/SLA 均未验（各 PR 另有说明）。托管 Linux/Windows CI 不等于门店实机；截图/证据为合成数据，不做 OCR 承诺。
