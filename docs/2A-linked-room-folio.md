# 2A 同店联房候选

基线 `6a2ce620c46ebaa915e478e53686a3ea714191b4` / 0011。范围依据 V1.1 与 C07-design-freeze 第2节，A 的算账脚本是测试资料，不是等分或退房政策。仅虚构资料，未授权真实支付、生产迁移、发布或后续批次。

## 存储和不可变归属

0012 新增同客户同店的 `linked_groups`、成员 `linked_group_members`、外部原交易 `linked_transactions`、逐房 `linked_allocations`。一预订仅属一组，主付预订必须是成员且不随其离店改写。每房原客账、房型/房间冻结归属、逐晚价、夜审、入住、退房和清扫均独立。收款由经办人明确提供各房整数分，不推断等分；合计必须严格等于原交易。退款引用同店同组正向原交易及其每房原分摊，不可借其它成员额度、改变方式或超退。

联房写通过既有 C04 命令，原交易、分摊、客账、审计、事件和幂等回执同事务。普通单房入口对联房分摊原流水退款、合并退房对该原流水退押，也同步追加联房退款追溯；独立单房押金仍按其自己的正向原流水原路退。定金转押内部结转不重复计实收，退款共享原始可退余额。原交易、原分摊及主付成员不改、不删。

所有单房/联房财务、入住、夜审、退房命令先取客户门店财务事务门，再取营业日、房型和预订锁；组合退房按稳定房型顺序、预订 ID 顺序。锁不跨店。0012 对财务、夜审及退房写安装版本门禁，升级前进程不参与新锁协议，写入必须被拒绝；不依靠旧 `/ready` 或前端隐藏来保护。较旧库仍只开放原版本能力。

## 员工 API

根路径 `/api/saas/v1/properties/:p`，均沿现有认证、选店版本及岗位；写要求 `Idempotency-Key`。

- `POST /linked-groups`：`reservationIds`（2–30，唯一）、`payerReservationId`。成员须属于选定客户门店且处于已确认或在住；主付必须为成员。返回组 `id`。
- `GET /linked-groups/:g`：成员状态、房间稳定 ID、交易与逐房分摊原引用；不返回宾客自由文本。只读也重新认证和校验选店。
- `POST /linked-groups/:g/folio`：`category`、正安全整数 `cents`、`method`、显式 `allocations:[{reservationId,cents}]`。退款另传 `originalTransactionId`，经办人仍传正金额，落账为负。定金、入住押金、房款规则与单房相同。允许分摊只给部分成员，不替未分摊的房间抵账。
- `GET /linked-groups/:g/checkout-preview`：可用逗号分隔 `reservationIds` 指定成员；省略表示全部当前在住成员。返回当日、选房列表、逐房报价和组合 `quoteVersion`。
- `POST /linked-groups/:g/checkout`：提交原预览、相同 `reservationIds`，如需退押，显式 `refunds:[{reservationId,originalId,cents,method}]`。`originalId` 是该房原正向客账 ID，不是组 ID。报价先校验，再同事务退款、逐房结清、释放占用、转脏及一房一清扫单。未提供足够退押/补账、报价过期、补审缺失或未到计划离店日均不提交。不自动挑来源、代退或裁定早退。主付房先离店可选其单房；剩余组与其他房账保留。
- 既有 `GET /operations/:op?command=linked.create|linked.post|linked.checkout`：原作用域/原经办人查回执，`unknown` 不等于未收款。丢响应保留原操作号；同号异参冲突。

每次请求包含当前有效 `selectionVersion`，它不是冻结款项字段。业务成员和分摊规范排序，同号重放不因 JSON 键或数组排列顺序不同变成新操作。沿用 C04 的 4096 字节业务命令上限和 HTTP 8kb 限制，过长组合明确拒绝、无部分提交，不默默截断。

## 合成迁移和验证

先 `npm ci`、`npm run lint`、`npm run build`、`npm test`，再以一次性回环 PostgreSQL 管理测试库运行 C06、C07、C08 和 `npm run test:integration:2a`。2A 还要求在独立检出目录构建固定旧基线 `6a2ce620c46ebaa915e478e53686a3ea714191b4`，将其 `dist/server/apps/api/src/main.js` 绝对路径放入 `PMS_2A_OLD_API_ENTRYPOINT`，不得用新候选冒充旧进程；缺旧构建时测试失败而非跳过。Linux CI 单独检出并构建这个固定版本。不要把并发建删公共测试角色的旧套件在同一实例并行。真实浏览器用 Playwright 自带 Chromium 或 `PMS_C01_CHROMIUM_BINARY`。

迁移命令 `npm run db:migrate`；0011→0012 同事务、可重跑，检查 `c07_one_physical_stay_per_room` 持续存在。程序未重启前禁止营业；旧进程写拒绝不代表生产升级已被批准。所有正式迁移、真实历史库回退以及 Windows 实机仍须另行验收。主线旧版本不识别0012会在新启动时失败关闭，运行中的旧版本由数据库门禁挡写。

## 交付状态

作者实测、独立六号候选SHA、CI结果和未验项由主控在 PR 逐项回填。本文不预填尚未执行的通过结果，不代表正式C09、C10或可营业。超住缺价、提前离店退款、免押经营规则未裁定。
