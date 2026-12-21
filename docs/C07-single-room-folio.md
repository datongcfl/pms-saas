# C07 单房入住、定金、押金与客账候选

执行：老幺6.1。设计见 C07-design-freeze.md；基线 ba5026ae，单机L08 4461f5a。

0010 新增不可变 folio_entries；预订定金、入住押金、房费收款独立类别。入住自动将剩余定金以一正一负内部结转为押金，不重复实收；可同次收押金和房费。入住状态、客账、审计、操作回执及事件经 C04 命令合同同事务。退款先锁订单，读取同店同单同类别正向原流水并累计已退，不得超额；不授予账目 UPDATE/DELETE。房间仍以稳定ID和原逐晚快照归属。

接口在既有 /api/saas/v1 下：
- POST /properties/:p/reservations/:r/check-in：selectionVersion、roomId、revision、depositCents、roomPaymentCents、quotedCents、method；两个本次收款字段可显式0，但入住后总押金必须正数。报价与原快照总额不同返回409。
- POST /properties/:p/reservations/:r/folio：selectionVersion、category、cents、method、可选originalId。cents必须正安全整数分；退款以originalId声明，调用者不传负金额。
- GET /properties/:p/reservations/:r/folio：selectionVersion，授权本店员工可读整数分文本及原引用，不读住客资料。
- GET /properties/:p/operations/:op：selectionVersion、command=folio.check_in或folio.post；先认证再查，未找到返回unknown而不是“未收款”。

写入口须Idempotency-Key。同号异参409；同号同意图只回原结果。余额由流水核算，不新造易失真的缓存。methods为cash/wechat/alipay/card/company；仅业务记账，未连接支付。

作者本地 Debian/Linux Node24.24.0、临时 PostgreSQL17.12、Chromium158：lint/build通过；原契约23/23；原C06双实例与库存/逐晚价/0007/0008回归1/1；新增C07集成1/1，涵盖真实浏览器经两个API办理定金、入住收款、必写审计失败完整回滚、同号恢复结果、异参冲突、并发退款和跨店拒绝。首次退款测试503暴露不可变表FOR UPDATE权限问题，改为已持有的订单锁串行核账后通过，无新增UPDATE授权。

未验/边界：独立审稿和CI尚未完成；未测Windows实机、真实历史升级；未做真实网络丢响应/进程重启后的回执回查；房型改名与合法停用历史归属需独立专项补齐（C08退房尚未实现）；本版只做单房，未实现夜审、退房、联房、目录消费者、外部服务身份或C09 UI联调。空roomPayment不代表已结账；未来房费挂账由C08。不得据此宣称C07全量验收通过或可营业。

执行命令：npm ci；npm run lint；npm run build；npm test；PMS_C02_TEST_ADMIN_URL=专用回环合成库 npm run test:integration:c07。现有CI新增C07步骤。升级只在隔离库验证；生产升级/回退及真实资金均未授权。
