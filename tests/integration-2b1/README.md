# 2B-1 作者测试（不代替六号独立复验）

仅合成、回环地址与临时 PostgreSQL 17 数据库。两个独立 API 和真实 Chromium 通过员工会话调用应用；没有调用支付机构，没有连生产。测试只操作自己新建的数据库。此处浏览器测试是员工 API 业务路径，不是 2B-2 正式前台或 Windows 实机验收。

1. 单独检出并构建 `2ffcdda77b28f5a5689d5462ee0c8a5987e84617`；保留其整个 dist 与依赖。将 `PMS_2B1_OLD_API_ENTRYPOINT` 指向该 checkout 的 `dist/server/apps/api/src/main.js`。旧 Worker 来自同一 dist，不是当前产物伪装版本号。
2. 从候选代码安装依赖并构建，按 C02/2A 说明设置专用回环测试库 `PMS_C02_TEST_ADMIN_URL` 与 Chromium。运行 `node --test --test-concurrency=1 tests/integration-2b1/*.test.mjs`，勿并行复用同一库的临时组角色。
3. 正向与反向证据：
   * accounts：显式免押、定金结转、同日零晚零元联房主付房离店、原路退款、收费违约金、末步清扫写入失败、丢响应查回、异参及并发拒绝。
   * interlock：跨实例夜审前后报价失效、收款/退款竞争；冻结夜价与历史归档不回写。
   * inventory：清扫完成不覆盖维修与其他有效预订。
   * prices：缺价、零分、房晚冲突、同号和异号并发、门店/岗位/撤权、零分夜审。
   * upgrade：0012 真实业务；历史可证、未知与孤立数据；七条新操作号旧进程请求逐条 503；旧成功号在新 API 查回和 POST 重放；旧 API/Worker 拒启，新 Worker 处理未知事件不报成功。
4. `snap()` 读取临时库所有 `pms_app` 表并逐行比较内容（不是只比行数）。末步清扫错误由测试触发器注入，独立序列只用来证明已到该步骤，不属于业务表。

未包含：实名数据、Windows 实机、真实收退款、对客试点以及正式 UI。CI、全套历史回归与指定候选需另附原始记录。
