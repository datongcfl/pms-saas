# S06｜在固定地址试用合入后的真实客户端

用在**开发者自己的 Linux / WSL 本机**。不是 PR 页面，也不是静态原型：打开的是选定提交编译的 PMS 工作台。两个真实 API 进程、一个分配到三店的 worker 和新建的临时 PostgreSQL 17 共用同一套合成数据。只监听 `127.0.0.1`，**没有发布到公网**；手机上的 `127.0.0.1` 指手机自身，不能据此访问开发机。

## 开始试用

条件：可信干净的 Git 仓库、Bash、git、tar、Node.js 24/npm、PostgreSQL **17** (`initdb`、`pg_ctl` 和同版服务器在 PATH)，不要以 root 运行。第一次构建通常需要联网从锁文件安装依赖。不需要已有数据库、业务备份、支付密钥或云服务账号；启动器不接受外部数据库目标。

在仓库根目录，更新你想看的版本，再运行：

```bash
git fetch origin main
bash ops/staging/run.sh "$(git rev-parse origin/main)"
```

等到 **PREVIEW_READY**，再从这台机器打开 **http://127.0.0.1:4178/**。终端会告诉你一次性本地账户文件的位置（仅当前用户可读，勿截图、上传或转发）。文件里的 `preview-a` 是合成甲的两店管理员，`preview-b` 是合成乙的一店管理员；第三个独立账户 `preview-platform` 仅用于 [平台运营入口](http://127.0.0.1:4178/#/platform)。酒店岗位不等于平台权限。账户口令每次新生成，不写进本仓库、CI 日志或版本元数据。

用甲的账户登录，选「甲一演示店」的「店长」进入门店工作台即可操作（备份面板位于「门店管理 → 数据恢复」）。每店有 101、102 两个房间、三天合成价格和一笔两晚预订。服务启动时以 UTC 当日作为本轮三店的虚构营业日；这不是酒店营业日政策。页尾和 [/staging-version.json](http://127.0.0.1:4178/staging-version.json) 显示实际构建的完整提交号。检查没有新界面时，先对照提交号，再刷新页面重新登录。作者可在 PR 正文另写「登录哪个岗位、去哪里、点哪个按钮、应该看见什么」；后端变更不会凭空出现一个新按钮。

## 更新和回退

保留当前完整 SHA。按 Ctrl+C，旧进程、独立库及临时口令全部清理后，再在**同一地址**运行新的完整 SHA。只从指定已提交 Git 快照构建，而不是取当前分支的未提交文件。只评估可信已复核的候选；不自动执行任意外部 PR。新的运行从空库重新构造合成数据，**上一次试填的内容不保留**。若新版构建、升级、登录或回读不通过，不出示就绪标记。恢复时用相同命令指定上一个已验证且含本启动器的完整 SHA；回退的是整套隔离试用环境，不是倒退生产数据库。固定端口冲突时失败，不替操作者杀占用者。

## 验证

以下命令会自建自清，错误退出非零。默认标准模式从指定提交执行 `npm ci`；在 CI 已经针对相同锁文件运行 `npm ci` 后，允许加 `PMS_PREVIEW_REUSE_DEPS=1` 复用该受信的安装目录。务必在依赖完整、未手改时才选择复用，不能把它当成新安装证据。

```bash
# HTTP：两台应用的 health/ready、未登录拒绝、真实登录和命令写入、
# 另一实例逐店读回两间房一笔订单；运营账号单独查看两个客户。
PMS_PREVIEW_SMOKE_ONLY=1 bash ops/staging/run.sh "$(git rev-parse HEAD)"

# 页面实点：需要预先装好 Playwright 对应 Chromium；缺浏览器直接失败，不降级。
# 可用 PMS_C01_CHROMIUM_BINARY 指定已安装兼容的 Chromium 可执行文件。
PMS_PREVIEW_SMOKE_ONLY=1 PMS_PREVIEW_BROWSER=1 bash ops/staging/run.sh "$(git rev-parse HEAD)"
```

HTTP 报告中的 `browser:null` 仅表示没有运行浏览器。浏览器模式另验两个独立浏览器会话：员工实际登录、选店、打开本店备份面板；运营实际登录、选择客户与查看详情。两者不等于实体门店 Windows、全部页面、人眼视觉或生产环境验收。worker 以进程就绪为证，不将无处理器的事件声称为已成功送达。

如以后要从手机打开同一云端试用地址，应另行授权一个**非生产**的云测试环境：先确定服务器/预算、访问名单、域名与 TLS，限制访问并使用虚构数据；CI 绿后独立构建确认过的 main 提交，部署前保存上版映射，登录和版本号实测通过后再切流。没有做上述授权与配置时，没有云网址、自动部署或云资源费用。

**Windows 原生入口**（PowerShell 7.4 或以上、Node 24、Git/tar.exe、PostgreSQL 17 bin 在 PATH，当前 Windows 用户可以启动临时数据库）。运行在当前用户私有临时目录中，登录文件继承只给该用户和 SYSTEM 的目录 ACL。管理员不要把网址或数据库转发到公网。打开本机浏览器的地址与上文相同：

```powershell
git fetch origin main
./ops/staging/run.ps1 (git rev-parse origin/main)
```

托管 Windows 浏览器烟测：先在相同锁文件的干净 checkout 安装依赖和 Playwright Chromium，再设 `$env:PMS_PREVIEW_REUSE_DEPS='1'; $env:PMS_PREVIEW_SMOKE_ONLY='1'; $env:PMS_PREVIEW_BROWSER='1'` 运行相同入口。这不等于实体酒店 Windows 的验收。
