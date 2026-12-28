# WYL DB

桌面数据库客户端，支持 **MySQL、达梦 DM8、人大金仓 KingbaseES、虚谷 XuguDB**，提供连接管理、对象树、SQL 编辑与执行、在线数据编辑、表设计器、结构比较与同步脚本、跨库数据迁移与校验、数据比较、导入导出及逻辑备份还原。

界面布局与配色沿用 WYL Ops（Electron + React 19 + Vite + TypeScript + 沙箱 CJS 预加载桥接 + AES-256-GCM 本地加密凭据库）。

## 常用命令

```bash
# 安装依赖
npm install

# 开发启动
npm run build && npm run desktop

# 驱动加载探针（Node 与 Electron 双运行态）
npm run probe
npm run probe:electron

# 类型检查、构建、单元测试
npm run typecheck
npm run build
npm test

# 启动本地 MySQL 8.0 测试容器（端口 13306）并运行端到端测试
npm run db:up
npm run test:db

# Electron 实机桥接与截图验证
npx electron scripts/verify-app.mjs

# 打包 macOS / Windows
npm run pack:mac
npm run dist:mac
npm run dist:win
```

## 测试数据库（Docker）

`docker/docker-compose.yml` 默认启动隔离端口的 MySQL 8.0（`127.0.0.1:13306`，密码 `wyl_dev_password`），并自动导入 `docker/init/mysql.sql` 中文夹具（`wyl_test` 与 `wyl_test_target`）。

达梦 DM8 与人大金仓 KingbaseES 的官方镜像受商业/试用授权限制，未在公共 Docker Hub 开放匿名拉取。导入官方镜像 tar 包后可通过 profile 启用：

```bash
DM_IMAGE=<镜像名> docker compose -f docker/docker-compose.yml --profile dm up -d dm8
KINGBASE_IMAGE=<镜像名> docker compose -f docker/docker-compose.yml --profile kingbase up -d kingbase
XUGU_IMAGE=<镜像名> docker compose -f docker/docker-compose.yml --profile xugu up -d xugu
```

> **内置驱动说明**：已内置 Node 原生驱动（`mysql2` / `dmdb` / `pg`）及四个数据库的官方 JDBC JAR 版本（存放于 `drivers/` 目录，需本机 Java 8+），在「新建/编辑连接 → 数据库驱动」下拉框中可直接选择或切换：
> - **MySQL**：`mysql2`（默认）、`mysql-connector-j-9.6.0.jar`、`8.0.33.jar`
> - **达梦 DM8**：`dmdb`（默认）、`DmJdbcDriver18-8.1.3.140.jar`、`8.1.2.79.jar`
> - **人大金仓 KingbaseES**：`pg`（默认）、`kingbase8-9.0.1.jar`、`9.0.0.jar`、`8.6.0.jar`
> - **虚谷 XuguDB**：`xugu-jdbc-12.3.9.jar`（默认，最新）、`12.3.7.jar`、`12.3.4.jar`（也支持在下拉框选择「自定义驱动文件…」接入 `XuguDB-NodeJS`）

## 进度跟踪

详细里程碑、D01–D18 完成情况与验证矩阵见 [docs/开发进度表.md](docs/开发进度表.md)。
