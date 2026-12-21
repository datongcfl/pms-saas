# C06 预订、排房与并发库存

基于云版 C05 #7（6bbd251）。0006 新增范围内预订与维修期表，运行角色不拥有表。跨表标识均带客户、店和适用房型；不改 C05 目录记录、房间内部 ID 或旧仓。未部署。

## 命令与接口

使用已认证会话、选店版本与 URL 内同一门店，调用端必须使用同一原号重试。预订/排房仅 admin、manager、frontdesk，维修期和目录停用仅 admin。C04 将业务变更、最小审计、事件和回执一次提交。所有 POST 同源 JSON 并携带 Idempotency-Key UUID（旧 C05 目录仍用原契约）。

- GET /api/saas/v1/properties/{p}/reservations?selectionVersion=…，可带 cursor；每页最多 50。
- GET /api/saas/v1/properties/{p}/reservations/{r}?selectionVersion=…。
- GET /api/saas/v1/properties/{p}/availability?selectionVersion=…&roomTypeId=…&kind=…&begin=…&end=…。
- POST /api/saas/v1/properties/{p}/reservations：selectionVersion、roomTypeId、kind、begin、end、channel；可选 roomId（明确排房）、channelOrderNo（按原文保存）。同店同渠道同原号冲突，其他门店可复用。
- POST /api/saas/v1/properties/{p}/reservations/{r}/assign：selectionVersion、roomId、revision。只能排到同房型的合法房间；成功后旧容量释放。
- POST /api/saas/v1/properties/{p}/maintenance：selectionVersion、roomId、begin、end，添加有起止时间的维修期；与既有占用冲突时拒绝。完整维修/保洁工作流不是本节。

## 规则与验收边界

时间口径为北京时间，过夜按 YYYY-MM-DD 日期边界，钟点/维修按 YYYY-MM-DDTHH:mm 输入实际分钟，统一使用半开区间。钟点库存暂用旧仓既有默认 30 分钟清扫缓冲，计算后冻结到本次容量承诺；用户不能通过请求改变缓冲。B01 才引入价格、时长配置、账务、超时转全天等产品规则。过夜不做 C07 入住和退房时刻建模。

同范围/房型先取共享类型锁，再按稳定顺序锁全部被实际区间或缓冲覆盖的北京房晚。查询只是预览，不预留库存。未排房内部选定一个可贯穿整段的物理房间作为容量占用，不公开为实际排房；尚不自动挪动已有预订。指定排房和换房要核对维修期、状态和并发预订；旧版本冲突。

C05 停用阶段门禁：0005 仍因缺占用证据返回 OCCUPANCY_NOT_VERIFIED。0006 才启用实际预订占用判断：停用、静态维护及容量重启共享同一类型锁且与排房竞争串行。仍有效的预留（含未来及钟点缓冲）阻断停用；明确无预留可停用。保留停用房资料，真正入住以后 C07 增加在住及历史账务规则，不把已过预订时段推断为实际退房，也不宣称房费归属验收已完成。
