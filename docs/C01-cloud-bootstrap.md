# C01 · 云端工程底座

依赖：P01 #2 已独立复审，合并 `c58bd1c30fc6f1ce4c63b08a0d64dc8b44bfba4d`。本卡未移植单机代码，不接触营业库；不是可营业、可部署或真实试点的版本。

## 启动：一个隔离库，一条流程

这是 C01 的单独基线。若要启动当前 C02 版，请走 [C02 角色与迁移](C02-scope.md)；以下命令刻意固定旧 C01 模式。

前置：Node.js 24、npm、独立的 PostgreSQL 17 测试实例。创建一个**空的合成数据库**，例如 `pms_c01_dev`，给临时开发用户读写该库权限；不要指向任何门店或共享业务库。下面只演示本机凭据；替换成自己的临时测试账号，不写入 Git。

```bash
export PMS_C01_VERIFY_BOOTSTRAP=1
export DATABASE_URL=postgresql://pms_c01_test:synthetic_only@127.0.0.1:5432/pms_c01_dev
npm ci && npm run build && npm run db:migrate -- 0001 && npm start
```

打开 `http://127.0.0.1:3000/`，应看到工程状态而非房态或营业页面。PowerShell 先用 `$env:DATABASE_URL = '同一测试连接串'`，同时设 `$env:PMS_C01_VERIFY_BOOTSTRAP = '1'`，再运行相同四个 npm 命令（PowerShell 7 可使用相同连接符）。默认只监听回环；`PMS_PORT` 默认 3000，`PMS_HOST` 默认 127.0.0.1。不自动读取 `.env`，不要在共享终端输出连接串。

- `GET /api/saas/v1/health`：进程存活，返回 `alive`。`GET /api/saas/v1/ready`：真实 PostgreSQL 及 C01 迁移标记就绪才返回 200。进程运行后数据库变不可用时返回 503，不能被当作成功；响应无连接串、SQL 或文件路径。
- 缺配置、缺构建、数据库不可用或没有 C01 迁移标记时，启动明确退出，不建店、不回退 SQLite、不创建 `pms.db`。
- `npm run start:worker` 是共享连接/配置校验的独立进程入口。仅确认数据库就绪；**尚不执行任务或工作流**，等相应后续任务。
- 目录对应：`apps/web` React；`apps/api` Express；`apps/worker` 进程入口；`packages/contracts` 端点契约；`packages/runtime` 显式配置；`packages/storage` PostgreSQL；`db/migrations` 迁移；`tests/{contract,integration,e2e}` 分层测试；`.github/workflows` CI。业务域/运维设施随对应阶段加入。

## 迁移、回退和守门

首批原子迁移只建立命名空间 `pms_meta`、迁移记录表和一条非业务记录。显式运行 `npm run db:migrate`，重复执行仍只留一条记录；应用启动不自行执行迁移。C02 才建立租户和门店表及运行角色，本卡未实现客户、账号、自动迁移或生产权限配置。

仅对全新本机 `pms_c01_*` 合成库可执行 `PMS_C01_LOCAL_ROLLBACK=1 npm run db:rollback`（PowerShell 先设同名变量）。停止应用和 worker；若有后续迁移标记或命名空间有其他对象，回退拒绝且事务回滚。不删除其他业务表，不使用级联删除；C01 命令不是线上回退方案。未来数据库部署需先具备备份/恢复、独立迁移与运行身份及另外授权。

## 验证

| 检查 | 命令 / 范围 |
|---|---|
| 锁定依赖、类型、构建、单元 | `npm ci`、`npm run lint`、`npm run build`、`npm test` |
| 真实 PG 集成、原子迁移、失败边界 | 将 `PMS_C01_TEST_DATABASE_URL` 设为独立空本机测试库，再运行 `npm run test:integration`；脚本限制库名和回环地址，拒绝已有应用表的测试库，不重置现有业务库 |
| Linux 浏览器 | 先 `npx --no-install playwright install chromium`（按机器需要安装浏览器系统依赖），再 `npm run test:e2e`；使用同一独立测试库，跑真实 API / 数据库 + 桌面宽度/手机宽度 |
| Windows 客户端兼容 | CI 构建、配置单元和真实 Chromium 测试；`PMS_C01_BROWSER_MODE=web-only` 启动静态预览，核对中文工作台状态与无后端时的明确提示。不称 Windows PostgreSQL 验收，也不是用户电脑实测 |

集成及 E2E 不并发争用同一个测试库。GitHub 流水线 Linux 提供独立 PostgreSQL 服务；Windows job 不是生产据点。C01 仅建立 A11 后续测量的真实数据库、浏览器和自动化基础；房态一万历史单、分页、查询数/前端耗时仍由 L07 和云版业务任务验证，**A11 不在此卡通过**。

## 依赖记录

Node 24 和 PostgreSQL 17 是本地/CI 基础。业务运行依赖选 Express、pg、React、React DOM，均直接对应方案，不加 ORM、任务中间件或旧 SQLite 驱动；TypeScript、Vite、类型声明、Playwright 是开发检查依赖，锁定版本进入 `package-lock.json`。测试 PostgreSQL 与浏览器二进制不提交仓库。未接入真实模型、支付、客户或部署平台。
