# C07 单房入住、定金、押金与客账候选

执行：老幺6.1。设计见 C07-design-freeze.md；基线 ba5026ae，单机L08 4461f5a。

0010 新增不可变 folio_entries；预订定金、入住押金、房费收款独立类别。入住自动将剩余定金以一正一负内部结转为押金，不重复实收；可同次收押金和房费。入住状态、客账、审计、操作回执及事件经 C04 命令合同同事务。退款先锁订单，读取同店同单正向外部原流水及原收款方式，跨定金转押金仍共享原收款可退上限；内部结转行不得作为外部退款来源；不授予账目 UPDATE/DELETE。每条客账在写入时冻结room_id及room_type_id，不在查询时读可变预订归属；原逐晚快照不改。

接口在既有 /api/saas/v1 下：
- POST /properties/:p/reservations/:r/check-in：selectionVersion、roomId、revision、depositCents、roomPaymentCents、quotedCents、depositMethod、roomPaymentMethod；两个本次收款字段可显式0，但入住后总押金必须正数。报价与原快照总额不同返回409。
- POST /properties/:p/reservations/:r/folio：selectionVersion、category、cents、method、可选originalId。cents必须正安全整数分；退款以originalId声明，调用者不传负金额。
- GET /properties/:p/reservations/:r/folio：selectionVersion，授权本店员工可读整数分文本及原引用，不读住客资料。
- GET /properties/:p/operations/:op：selectionVersion、command=folio.check_in或folio.post；先认证再查，未找到返回unknown而不是“未收款”。

写入口须Idempotency-Key。同号异参409；同号同意图只回原结果。余额由流水核算，不新造易失真的缓存。methods为cash/wechat/alipay/card（企业挂账需后续独立验收，C07明确拒绝）；仅业务记账，未连接支付。

作者本地 Debian/Linux Node24.24.0、临时 PostgreSQL17.12、Chromium158：lint/build通过；原契约23/23；原C06双实例与库存/逐晚价/0007/0008回归1/1；新增C07集成1/1，涵盖真实浏览器经两个API办理定金、入住收款、必写审计失败完整回滚、同号恢复结果、异参冲突、并发退款和跨店拒绝。本轮补修另验入住押金合计超安全整数拒绝、外部原流水方式约束及A03直接收10000现金押金+14100支付宝房费。首次退款测试503暴露不可变表FOR UPDATE权限问题，改为已持有的订单锁串行核账后通过，无新增UPDATE授权。

未验/边界：独立审稿和CI尚未完成；未测Windows实机、真实历史升级；已通过浏览器丢弃服务端已提交响应、实际重启API后查回执及同号重放；历史归属已用独立种子的已退房历史夹具核对房型数据库配置改名、房间公开接口改名及合法停用后完整客账不变；这不是C08退房或房型改名UI验收；本版只做单房，未实现夜审、退房、联房、目录消费者、外部服务身份或C09 UI联调。空roomPayment不代表已结账；未来房费挂账由C08。不得据此宣称C07全量验收通过或可营业。

执行命令：npm ci；npm run lint；npm run build；npm test；PMS_C02_TEST_ADMIN_URL=专用回环合成库 npm run test:integration:c07。现有CI新增C07步骤。升级只在隔离库验证；生产升级/回退及真实资金均未授权。

附加兼容：worker版本门禁补0008/0009/0010，合成0010库的最小worker身份启动并轮询未知事件进入失败/重试，而不是伪报处理成功；未新增生产事件处理器。

复审 P1 修订：相邻确认预订保持合法；物理房任何时刻仅一条在住，按房型排他门与同店物理房部分唯一索引双层保证。两 API/Chromium 覆盖先早后晚、先晚后早及同房同时请求，各一成功一冲突。被拒订单和原定金余额不变，无新增操作/审计/成功事件。退房接口不在本 PR；释放后再入住的业务链由 C08 验收。
