# 2A · 联房员工流程验证

从仓库根目录执行。只使用一次性本机 PostgreSQL 17 和虚构资料，不接真实支付或生产。安装仓库锁定依赖后：

```sh
npm run build
# Build the fixed 6a2ce620 baseline in a separate checkout; do not use the candidate build here.
export PMS_2A_OLD_API_ENTRYPOINT=/absolute/path/to/baseline/dist/server/apps/api/src/main.js
# 指向自己建立的回环地址测试管理库；库名须匹配 pms_c01_* 等测试前缀。
export PMS_C02_TEST_ADMIN_URL='postgresql://postgres@127.0.0.1:5432/pms_c01_fixture'
# 若未使用 Playwright 自带 Chromium，指定本机可执行文件：
# export PMS_C01_CHROMIUM_BINARY=/absolute/path/to/chromium
node --test tests/integration-2a/linked.test.mjs
```

运行账号须可创建和删除临时库及角色；勿与其他会创建同名公共角色的 C 系列用例在同一实例并行。测试中每次创建专用业务库，测 0011→0012 及重跑。两个 API 进程和 Chromium 从选店、预订、入住、夜审走到联房回执查询及结账。浏览器操作是当前员工接口，不代表正式 C09 前端或 Windows 验收。13、27 分及 3334、3334、3333 分是虚构逐房分摊，不是等分经营规则。

按原分摊限额退款；校对按房账、保洁、审计及事件、已提交回执。末房故障只在临时库内注入，串行计数确认事务实际经过第一间房；业务表全量行内容一致才算回滚。结账后按每房及集团总数核对，不按 HTTP 200 或测试用例数量推断验收通过。
