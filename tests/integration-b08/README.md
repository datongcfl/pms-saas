# B08 合成集成测试

只在一次性回环 PostgreSQL 17 上运行。`PMS_C02_TEST_ADMIN_URL` 指向管理连接（库名以 `pms_c01_` 开头）；测试会自行创建并删除临时数据库和角色，不使用任何营业库。

需要额外准备固定 0022 API（候选 `52c7651a4f25f765ac61d3a51e13d3963ce19a11`）的已构建入口，用于旧写版本门禁测试：

```bash
git checkout 52c7651a4f25f765ac61d3a51e13d3963ce19a11
npm ci && npm run build
export PMS_B08_OLD_API_ENTRYPOINT=<该检出>/dist/server/apps/api/src/main.js
export PMS_C02_TEST_ADMIN_URL=postgresql://<临时用户>@127.0.0.1:<port>/pms_c01_b08_verify
export PMS_C01_CHROMIUM_BINARY=<Chromium 可执行文件>
npm run test:integration:b08
```

覆盖：同名截图跨店不覆盖与对象键、反馈提交/幂等/本人—admin 读取边界/状态、同毫秒反馈游标、操作台账不存反馈原文（只存摘要）并可查单、附件下载票（过期、一次性、撤权后旧票不复活）、Worker 删除任务与请求人撤权后不再删除并可查失败原因、ZIP 截图清单逐项 SHA-256、经营报表与渠道核账的 xlsx 逐分对照、管理员可下载同店经理导出、0022→0023 保留旧行，以及 0022 旧 API 进程升级后被写版本门禁拒绝。

`PMS_B08_EVIDENCE_DIR` 只在 CI 中用于收集 TAP 日志；测试本身只写临时库。真实酒店 Windows、实体打印机、真实历史 SQLite、真实支付/生产/试点仍不验。
