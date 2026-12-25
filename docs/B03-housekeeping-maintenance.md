# B03 · 保洁派单、维修与在住故障

**候选开发记录，不是封存、发布或营业放行。** 只提交草稿 PR，等六号独立业务验收、独立架构核查、Muse 终审与店主裁定。

- 基线：main `6633453e8041386c6f9c7f53a7fa0ce71a145c3d`，Tree `258ab7455d4d6ee0a29ca58e62923ca505fb79c6`，0016；B02 已封存。
- 店主批准原始任务单：[PR #22 评论](https://github.com/datongcfl/pms-saas/pull/22#issuecomment-7949427814)；上游 [V1.0](PMS-SaaS-V1.0-开发方案.md) §05 B03、§06 A01/A02/A10、[验收索引](acceptance-index.md)、[B02](B02-stay-changes-cancellation.md)、[C09](2B2-c09-workbench.md)。
- 增量迁移 0017，只做同客户同店保洁派改撤、报修及解决、维修时段创建及解除与静态锁、C09 对应交互。B04–B09、会员价/协议价、S01+、真实支付、生产部署与历史 SQLite 实迁均不在本批。
- 候选精确 SHA、Tree、作者与独立复验绑定的版本、实际测试日志及 CI 链接须在草稿 PR 正文与评论中填写；仓库正文不写自引用候选 SHA 或把尚未实测的测试标作已通过。

## 团队与执行记录

老幺负责范围、共享契约、集成和 PR 交付，不代定经营规则。六个 GPT-6.2 Astra 的职责互不重叠：

| 分工 | 写入范围及责任 |
| --- | --- |
| 一号 | 后端 TS，统一写命令/回执、权限、占用、房态及版本门禁 |
| 二号 | C09 客户端，按角色可见的房务交互与错误反馈 |
| 三号 | 0017 增量 SQL 迁移、RLS、最小投影及写保护 |
| 四号 | 新增独立 B03 测试、旧夹具固定版本及 CI |
| 五号 | 独立只读架构与代码审查，不修改实现或作者测试 |
| 六号 | 独立真实业务复验，不修改实现或作者测试 |

固定协作原则：整体审视局部并主动查关联影响；把店主描述转为完整可验收工作；独立思考、授权内自主执行及自验；重大经营规则由店主裁定，不改变需求或扩大范围；维护多代理一致性，以明确证据和大白话汇报。PR 留下实际写入范围、关键取舍、修前/修后、失败记录和未验边界供 Muse 复跑。

## 验收不变量

1. 工单按稳定在职员工 ID 指派。同一物理房最多一张未完成清扫任务。已指派清扫仅该保洁本人可见/确认；未指派可由有独立清扫权限的本店保洁确认；管理/前台可派改撤，独立清扫授权才允许确认。同名不混单、停用和撤权后工单仍能恢复。保洁不看住客/订单号/房价/金额。
2. 在住报修不自动改房、不改账、不卡正常退房。未解决 blocking 故障与清扫未完成分别阻断实际入住/在住迁入；净空房状态须反映故障。advisory 不阻断预订、排房、入住或移动。
3. 维修锁定、解除及 blocking 故障解决仅 admin/manager；其他岗位不能直调越权。修前校验实际重叠已确认/在住房；动态维修解除保留历史而非 DELETE，所有消费者统一读取有效期。小店无需设置店长，由已定义授权与岗位决定能力。
4. 0017 RLS 和旧进程写门禁必须实际运行验证。新号旧进程503、成功旧号能查询/重放；命令、业务、审计、事件、回执同事务，跨店或失败零残留。
5. 不设固定单店人员数和固定维修时长经营规则。技术资源边界与合法日期校验独立于商户政策，未达到边界的真实业务请求才进入库存锁。

## 二项开工阶段跨模块风险

五号基线静读发现：维修释放过滤不仅影响库存候选和看板，也影响实际入住以及夜审超住补锁。另一处为0016首张清扫单任务ID等于订单ID，即使删去 reservation_id 字段也可能泄露订单身份。这些须作为真实升级、退房、确认、旧回执复验项；实际改动、对照与证据在候选冻结后补充。

## 0017 实现契约与兼容

- 每次房务写入仍通过现有 C04 命令操作号及门店范围。新增故障/派单/维修解除与已有确认、维修创建及静态锁的回执注册保持原业务事务，验收失败须无业务、回执、审计或事件增量。
- 0017 新增 `room_faults`（复合门店外键、FORCE RLS、有限更新、操作引用），`cleaning_orders.assigned_to` 稳定员工关联、独立待扫任务 ID、`room_maintenance_periods.released_at/released_by`。原已完成清扫历史、原回执与原订单/账务保留；迁移只换掉未完成且 ID 等于订单 ID 的工单编号，新任务独立 UUID。升级前未提交的待扫页面需刷新。既有经办人可按原操作号回查或重放历史成功结果（历史回执可能保留旧工单 ID）。
- 对旧 0016 API，受保护写入必须 503 且无残留；运行中的旧 API 不允许以新号修改 0017。新 0017 保留历史同号同参成功回执。旧 0011–0016 固定夹具继续独立历史回归；旧 B02 fixture 只明确迁移目标 0016，不削减业务断言。
- 维修创建先校验日期及最大 31 天技术跨度，再按房型、房晚锁序；静态无限期锁通过房型排他锁、营业日锚点和所有受保护在住/已确认记录复核，不以有限日期窗口代替无限期语义。解除单独在同一房型门禁下更新，不物理删除。
- 有效维修读取统一覆盖库存候选（查房/建单/排房、B02 换房/续住/改期、钟点转全天）、今日/7/30天看板及保洁投影、实际入住、夜审超住补锁。单房分页维修列表不受当前可视日期窗口限制。
- 房务安全员工目录仅返回员工稳定 ID、脱敏员工编号与岗位，不返回账号名、手机号或凭据。存量系统没有姓名字段，测试使用两个真实不同账号对应同一合成业务名，不凭空新增姓名收集。

各路径均相对于现有 `/api/saas/v1/properties/:p` 前缀；读用当前 `selectionVersion`，写带 `selectionVersion`、`Idempotency-Key`，可显式传当前所选员工角色，不可提升实际授权。

| 方法、路径 | 输入/回执要点 | 角色 |
| --- | --- | --- |
| GET /housekeeping/staff | staff[{userId,label,role}] 最小目录 | admin / manager / frontdesk |
| POST /cleaning-orders/:id/assign | assignedTo=UUID 或 null，派改撤统一入口；b03.cleaning_assign | admin / manager / frontdesk |
| POST /cleaning-orders/:id/confirm | cleaning.confirm；确认时重核占用、授权与指派 | 独立 can_confirm_clean；保洁仅本人/未指派 |
| POST /rooms/:id/faults | impact=blocking 或 advisory；summary；b03.fault_report | admin / manager / frontdesk / housekeeping |
| POST /room-faults/:id/resolve | resolutionNote；b03.fault_resolve | admin / manager |
| POST /maintenance | roomId, begin/end 门店本地时间；inventory.maintenance | admin / manager |
| POST /maintenance/:id/release | b03.maintenance_release | admin / manager |
| GET /rooms/:id/maintenance | 可选 cursor，活动维修记录分页 | admin / manager / frontdesk |
| POST /rooms/:id/maintenance-lock | locked, revision；catalog.room.maintenance（保留旧入口） | admin / manager |
| GET /workbench | b03:true，按角色的待扫任务和故障、有效维修时段 | 本店相应角色，两种投影 |

两种故障级别均仅授权 admin/manager 解决。店主原单仅明确 blocking 解决权限制、未指定 advisory 的额外前台解决权，本期保守不扩权；是否增加 advisory 日常解决权待另行裁定。故障文本前后端限制 1–120 Unicode 字符、控制字符以及显然的手机号/证件/邮箱；保洁投影只显示故障分类，无原始自由文本。自由文本不可能自动识别任意人名等所有隐私，提示严禁录入，日志/操作语义摘要不直接保存文本，不声称完全PII检测。

主要新增错误：ROOM_FAULT_BLOCKED 409、INVALID_FAULT_INPUT 422、FAULT_NOT_OPEN 409、CLEAN_ASSIGNEE_UNAVAILABLE 409、CLEAN_TASK_ASSIGNED_ELSEWHERE 403、MAINTENANCE_NOT_ACTIVE 409；既有脏房、库存、角色和选店版本错误保留，一一在前端映射中文。

## 修前证据与联调记录（不代替冻结候选正式验收）

- 0016 真实数据库、双 API：人员目录、报修、撤派接口 404；真实入住退房的初次清扫单 ID 等于订单 ID。
- 0017 隔离 PostgreSQL 17.12 四组 SQL smoke：迁移/独立任务 ID、RLS/权限、故障与清扫独立放行、维修历史与旧协议门禁，4 组通过（不是双 API 验收）。
- 二号实际 Chromium 首轮发现 JSX 运行时缺 React 导入会白屏，修正后四岗位三宽合成 HTTP 点验通过（替身请求，不计实库）。
- 作者第一轮本地数据库误用 SQL_ASCII，正常中文故障文本触发 CHECK，6/11，五项在中文处失败。保留日志；将本地临时集群显式初始化为 UTF-8，新增环境编码断言，未弱化业务测试。随后 UTF-8 PG17.12、双 API 与真 Chromium 第二轮专项 12/12，0 失败/取消/跳过（尚未绑定最终候选 SHA；以正式冻结 Tree 的全量及独审复跑为准）。
- [复跑与证据索引](../tests/integration-b03/README.md)。命令 npm ci、npm run lint、npm run build、npm test、npm run test:e2e、既有 C01–C10/B01/B02 共114项及 npm run test:integration:b03；运行后按实际日志及 GitHub Actions 产物填写正文。CI 新增 linux-b03/windows-b03，真实PG17+双API+Chromium，证据上传前扫描。

## 未验与后续界线

真实门店 Windows 实机、实体打印机、营业历史 SQLite 实迁、真实支付、生产及对客试点未验；正常关闭历史卡顿仍跟踪（14 正常关闭未复现 + 6 强制中断对照，不是 6 次业务故障）。不启动 B04–B09、会员/协议价、S01+；后续由店主明确批准。正式冻结 SHA、全量测试计数、六号独立验收及 Muse 终审留在草稿 PR 正文/评论。

## 店主追加归档（仅文档）

按店主 2026-12-22 的明确指示，在同一个 docs 目录归档 [V1.1 产品与技术总纲原文](PMS-SaaS-V1.1-产品与技术总纲.md)。与本次提供的原附件逐字节一致（16336 bytes，SHA-256 `c249f72dea6125bce762774820142ec302ebd3b34d17b1da6513ba76be60c73d`）；V1.0 原文未改。入口补充主控及子代理阅读顺序；原总纲的历史代码基线与尚待核实的商业假设保留原文，不替代已批准 V1.1 排期、本批任务和后续店主裁定，不构成新增开发、支付、上线或对客授权。
