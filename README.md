# 做一个不折腾驱动的国产信创数据库客户端：WYL DB 1.0.0 上手与架构拆解

[简体中文](README.md) | [English](README.en.md)

## 下载 WYL DB 1.0.0

| 平台 | 下载 |
| --- | --- |
| macOS Apple Silicon（ARM64） | [DMG](https://github.com/wyl1924/wyl-db/releases/download/v1.0.0/WYL-DB-1.0.0-mac-arm64.dmg) · [ZIP](https://github.com/wyl1924/wyl-db/releases/download/v1.0.0/WYL-DB-1.0.0-mac-arm64.zip) |
| macOS Intel（x64） | [DMG](https://github.com/wyl1924/wyl-db/releases/download/v1.0.0/WYL-DB-1.0.0-mac-x64.dmg) · [ZIP](https://github.com/wyl1924/wyl-db/releases/download/v1.0.0/WYL-DB-1.0.0-mac-x64.zip) |
| Windows（x64） | [安装程序 EXE](https://github.com/wyl1924/wyl-db/releases/download/v1.0.0/WYL-DB-1.0.0-windows-x64-setup.exe) |

[全部发布版本](https://github.com/wyl1924/wyl-db/releases) · [SHA256 校验值](https://github.com/wyl1924/wyl-db/releases/download/v1.0.0/SHA256SUMS)

在日常开发与信创改造项目中，很多人都会遇到一个很真实的痛点：**业务库还在 MySQL，目标库却要同时对接达梦 DM8、人大金仓 KingbaseES，甚至虚谷 XuguDB。**

手头的通用客户端往往不是体量臃肿、就是对国产库的 SQL 方言拆分和数据类型映射支持粗糙；好不容易装好软件，又得四处找对应版本的 JDBC JAR、手动配驱动类、担心明文存密码；遇到结构对比、跨库迁移、数据校验或用户授权，还得再拼凑好几个脚本工具。

**WYL DB 1.0.0** 就是为了把这些高频工作收拢到一个轻量、中文友好、安全边界清晰的桌面客户端里。它基于 **Electron 45.8 + React 19 + Vite 8 + TypeScript 7** 构建，沿用 WYL Ops 的极简墨绿配色与安全沙箱架构，原生打通 **Node 驱动 + 零依赖 Java JDBC 边车** 双运行态，现已打包发布 macOS（ARM64 / x64）与 Windows（x64）安装包。

---

## 一、工作台一览：四库统一入口

打开 WYL DB 后，左侧是极窄功能导轨与分组连接树（生产 / 测试 / 开发），中间是多标签工作区，右侧是可随时收起的对象信息面板。不同数据库以独立色标徽章（`My` / `DM` / `KB` / `XG`）区分，连接状态用圆点一目了然。

![WYL DB 数据库工作台总览（注：图中两个 MySQL 连接已实连本地 Docker MySQL 8.0.46，达梦 DM8、人大金仓、虚谷 XuguDB 为离线示例配置）](docs/images/01-home-connections.png)

> [!NOTE]
> 上图及后续实机演示均由 Electron 客户端直连本地 Docker `MySQL 8.0.46`（`wyl_test` 与 `wyl_test_target` 中文测试库）实时运行截取；达梦 DM8、人大金仓、虚谷 XuguDB 卡片为离线示例配置，仅用于展示多库种分组与徽章呈现。

---

## 二、免折腾驱动 + 本地加密凭据库

国产数据库接入最烦人的往往是“找驱动”和“配环境”。WYL DB 在 `drivers/` 目录直接内置了 **Node 原生驱动**与 **10 个官方 JDBC JAR**，新建或编辑连接时只需在下拉框里直接选择或切换版本，也可以接入自定义 `.jar` 或本地 Node 驱动（如 `XuguDB-NodeJS`）：

| 数据库 | Node 原生驱动 | 内置官方 JDBC JAR（需本机 Java 8+） |
| --- | --- | --- |
| **MySQL** | `mysql2`（默认推荐） | `mysql-connector-j-9.6.0.jar`、`8.0.33.jar` |
| **达梦 DM8** | `dmdb`（默认推荐） | `DmJdbcDriver18-8.1.3.140.jar`、`8.1.2.79.jar` |
| **人大金仓 KingbaseES** | `pg`（默认推荐） | `kingbase8-9.0.1.jar`、`9.0.0.jar`、`8.6.0.jar` |
| **虚谷 XuguDB** | 支持自定义路径接入 | `xugu-jdbc-12.3.9.jar`（默认推荐）、`12.3.7.jar`、`12.3.4.jar` |

![新建数据库连接弹窗：支持四库切换、驱动选择、AES-256-GCM 凭据保存、只读保护、SSL 与 SSH 隧道](docs/images/02-connection-modal.png)

在「偏好设置 → 数据库驱动运行态诊断」中，客户端会实时检测 Node 原生驱动与本机 Java 环境，并列出每个数据库已内置的 JDBC 版本及驱动类名：

![偏好设置与数据库驱动运行态诊断：全部 3 个 Node 原生驱动与 4 类 JDBC 驱动（含 Java 8 检测）全部就绪](docs/images/10-settings-drivers.png)

**安全性与工程细节**：
- **零依赖 JDBC 边车**：[JdbcBridge.java](desktop/jdbc/JdbcBridge.java) 编译为 Java 8 字节码（兼容 JDK 8 / 11 / 17 / 21+），通过 `stdin`/`stdout` 上的 UTF-8 按行分隔 JSON 与 Electron 主进程通信，不依赖任何第三方 Java 库。
- **凭据加密保险库**：[vault.mjs](desktop/vault.mjs) 默认采用 **AES-256-GCM** 加密保存密码和 SSH 口令（独立 `0600` 权限 256 位随机密钥文件 `.vault.key`，原子临时文件 rename 写入），避免未签名 macOS 构建反复弹钥匙串授权，也预留了 Windows DPAPI / `safeStorage` 开关。
- **连接配置脱敏导出**：导出 JSON 时自动剔除全部密码与口令，方便团队共享连接清单。
- **生产防误操作**：支持分组环境标识、**只读模式**（在 IPC 入口硬拦截写操作与 DDL）、SSH 隧道（密码或私钥）、SSL 以及 `allowPublicKeyRetrieval` 一键勾选重试。

---

## 三、SQL 工作台、对象树与对象检视

查询页采用经典的四栏布局：左侧对象树按库 / 模式 / 表 / 视图 / 函数 / 过程 / 触发器 / 序列懒加载；中间是带语法高亮与元数据表列名补全的 SQL 编辑器；下方是虚拟滚动结果网格；右侧是对象信息面板——把「浏览数据 / 设计表 / 查询 100 / 导出 CSV」常用操作放在最顶部，紧接列结构、主键、索引/外键统计与完整 DDL 预览。

![SQL 查询工作台：执行 JOIN 聚合查询返回中文数据，左侧展开 wyl_test 对象树，右侧展示 t_order 结构与 DDL 预览](docs/images/03-query-tree-inspector.png)

几个非常实用的细节：
- **方言感知脚本拆分**（[split.mjs](desktop/db/dialects/split.mjs)）：正确处理 MySQL 的 `DELIMITER`、达梦 PL/SQL 的 `BEGIN…END;` 与独立 `/` 终结符、以及人大金仓的 `$$…$$` 美元引号函数体，避免复杂存储过程被错误截断。
- **执行安全闸门**：自动识别 `DROP`、`TRUNCATE`、`ALTER` 以及缺少 `WHERE` 的 `UPDATE`/`DELETE`，执行前弹出二次确认；支持关闭自动提交、手动提交/回滚，并在关闭存在未提交事务的标签时发出提醒。
- **多格式结果复制与导出**：支持多结果集页签、执行日志与 `EXPLAIN` 执行计划；底部一键复制为 `TSV / CSV / INSERT / Markdown`，顶部直接导出 `CSV（UTF-8 BOM）`、`Excel（零依赖 SpreadsheetML .xls）`、`JSON` 和 `SQL`。
- **查询历史与片段**：持久化最近 500 条 SQL 的耗时、影响行数与错误信息，并内置常用诊断片段。

同时内置 **深色（极简墨绿）** 与 **浅色** 双主题，以及高对比度辅助文字选项：

![浅色主题下的 SQL 查询工作台](docs/images/11-query-light-theme.png)

---

## 四、在线数据编辑与可视化表设计器

双击表或在右侧对象面板点击「浏览数据」，即可进入分页浏览与在线编辑页，支持 `WHERE` 过滤、`ORDER BY` 排序、`⌘/Ctrl+N` 置为 `NULL`、JSON / 大字段完整查看、CSV 映射导入与多种格式导出。所有修改先在前端暂存，支持预览将要执行的 SQL 后再统一提交；遇到**无主键表**（如 `t_no_pk_log`）会自动切换只读并提示原因，避免误改重复行。

![在线数据浏览与编辑（t_customer）：支持中文、JSON、NULL 展示及过滤排序与导入导出](docs/images/04-data-editor.png)

可视化表设计器覆盖 **列、索引、外键、选项与检查约束** 四个子页签，像 `BIT(1)` 的默认值 `b'0'`、保留字列名 `order`、中文注释都能准确回显与生成，点击「预览 SQL」即可审阅目标方言的 `CREATE` / `ALTER` 语句后再执行。

![可视化表设计器（t_order）：清晰管理列类型、主键、可空、自增、默认值与中文注释](docs/images/05-table-designer.png)

---

## 五、结构比较与依赖排序同步

[diff.mjs](desktop/db/diff.mjs) 支持**同库种或跨库种**（MySQL ↔ 达梦 DM8 ↔ 人大金仓 ↔ 虚谷）比较表、视图、序列、函数、过程和触发器。跨库对比时会使用规范化语义类型签名，并可勾选忽略大小写与注释差异，大幅减少噪声。

在本地 `wyl_test` 与 `wyl_test_target` 的实时比对中，工具准确识别出 **3 个新增对象**（`t_no_pk_log`、`t_order`、`v_customer_orders`）和 **1 个变更对象**（`t_customer` 的列宽变化、新增列与目标多余列 `legacy_flag`），并生成 **12 条按外键拓扑排序的同步脚本**（先父表后子表、先建表后加外键），支持勾选对象、导出 `.sql` 或直接在目标库执行：

![结构比较与同步：展示差异分类树、字段级变更明细与 12 条依赖排序同步脚本](docs/images/06-schema-compare.png)

---

## 六、跨库数据迁移向导：映射可改、断点可续、结果可验

迁移引擎（[migrate.mjs](desktop/db/migrate.mjs) + [typeMap.mjs](desktop/db/dialects/typeMap.mjs)）采用清晰的五步向导：**选择源与目标 → 选择迁移表 → 类型映射与 DDL → 执行迁移 → 校验报告**。

![跨库数据迁移向导（第 3 步：类型映射与 DDL）：支持逐列修改目标类型、查看转换提示与目标 DDL 预览](docs/images/07-migrate-mapping.png)

相比简单的“导出再导入”，它针对实际迁移踩坑做了几项关键设计：
- **双向类型映射与风险提示**：例如 MySQL `TINYINT(1)` → DM8 `BIT`、`BIGINT UNSIGNED` → `DECIMAL(20,0)`；当目标达梦实例 `LENGTH_IN_CHAR=0` 时，会提示按字节放大 `VARCHAR` 长度以防中文截断。
- **无损 `raw` 读写通道**：驱动层提供 `opts.raw` 模式，避免 `BIT`、`BLOB`、`JSON` 在经过显示层格式化后丢失原始字节或变成截断的 `0x...` 字符串。
- **延后外键 + 断点续传**：先按拓扑序建表，数据写完再统一补建外键并重置自增/序列；有主键表按游标分批并将断点持久化到磁盘，中断后可续传不重复写入。
- **自动校验与报告**：迁移完成后可核对行数与抽样 **SHA-256 校验和**，并导出 Markdown 或 HTML 迁移报告。

---

## 七、按主键数据比较与逻辑备份还原

在「数据比较与备份还原」模块中，既可以整库自动匹配同名表，也可以筛选单表按主键逐行比对差异。遇到目标缺表或无主键表（图中 `t_no_pk_log`、`t_order`），会自动归入“已跳过”并标注原因；对有差异的 `t_customer`，则准确算出 **一致 1 · 新增 2 · 更新 1 · 删除 1**，按 `INSERT / UPDATE / DELETE` 分类生成同步 SQL，支持单独复制或勾选执行。

![数据比较与同步：实时对比 wyl_test 与 wyl_test_target，按表生成可分组筛选的 INSERT / UPDATE / DELETE 同步脚本](docs/images/08-data-compare.png)

切换到「逻辑备份与还原」页签，可流式导出包含建表 DDL、数据（可选含 `DROP` 与视图）的 UTF-8 `.sql` 文件，并利用方言拆分器执行分句还原与错误控制。

---

## 八、跨四库用户与权限管理

1.0.0 版本重点补齐并打磨了独立的 **用户与权限管理** 模块（[users.mjs](desktop/db/users.mjs) + [UsersView.tsx](src/views/UsersView.tsx)），统一适配 MySQL `SHOW GRANTS`、达梦 `DBA_*_PRIVS`、人大金仓 `pg_roles` / `aclexplode` 以及虚谷用户权限体系：

![用户与权限管理：集中管理账户状态、认证插件、角色成员与结构化权限标签](docs/images/09-users-management.png)

- **账户清单一目了然**：区分系统账户、当前登录账户、超管/DBA 与锁定状态，支持搜索与「隐藏系统」过滤。
- **结构化权限与原始 SQL 双视图**：把复杂的授权语句解析成作用域（全局 / 数据库 / 模式 / 表 / 角色）、目标对象、权限标签与转授标记，支持按范围快速授权或回收。
- **密码自动脱敏**：所有新建用户与改密 SQL 在预览、日志和提示中均通过 `redactPasswordSql` 自动替换为 `'******'`，防止明文泄漏。

---

## 九、整体架构速览

```mermaid
flowchart LR
  subgraph Renderer["渲染进程 (React 19 + TypeScript 7)"]
    UI["查询 / 数据编辑 / 表设计 / 用户 / 比较 / 迁移 / 备份"]
  end

  subgraph Bridge["安全边界"]
    Preload["沙箱预加载桥接 (preload.cjs)\ncontextIsolation + sandbox: true"]
  end

  subgraph Main["Electron 主进程 (desktop/main.mjs)"]
    IPC["IPC 路由与只读/安全校验"]
    Store["store.mjs (配置/历史/片段)"]
    Vault["vault.mjs (AES-256-GCM)"]
    Engines["引擎层: diff / migrate / dataCompare / backup / users"]
    Dialects["方言层: mysql / dm / kingbase / xugu\n(split / ddl / typeMap)"]
  end

  subgraph Drivers["双运行态驱动层"]
    NodeDrv["Node 原生: mysql2 / dmdb / pg"]
    JdbcSidecar["JdbcBridge.java (Java 8+ NDJSON)"]
    Jars["10 个内置官方 JDBC JAR"]
  end

  UI --> Preload --> IPC
  IPC --> Store
  IPC --> Vault
  IPC --> Engines --> Dialects
  Engines --> NodeDrv
  Engines --> JdbcSidecar --> Jars
```

渲染进程完全开启 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，所有文件读写、网络通信、SSH 隧道和子进程调度均经由受控的 `window.WylDesktop` IPC 通道完成。

---

## 十、验证现状与快速上手（实事求是）

| 项目 | 当前状态 | 说明 |
| --- | --- | --- |
| **单元测试** | ✅ `13/13` 通过 | 覆盖方言解析、脚本拆分、安全拦截、四库 DDL/ALTER、双向类型映射、跨方言 Diff、数据比对、导入导出脱敏、用户权限 SQL 与密码脱敏 |
| **MySQL 8.0.46 实库** | ✅ E2E 全通 | Docker `13306` 中文测试夹具验证元数据、结构比较、同步排序、数据比较、迁移与 SHA-256 校验和、备份还原往返 |
| **内置 JDBC 驱动** | ✅ `10/10` 实载校验 | `mysql-connector-j` / `DmJdbcDriver18` / `kingbase8` / `xugu-jdbc` 全部通过 `JdbcBridge` 加载检测 |
| **DM8 / 金仓 / 虚谷实库** | ⏳ 待授权镜像/实例 | 官方 Docker 镜像需商业/试用授权，`docker/docker-compose.yml` 已预留 `--profile dm / kingbase / xugu`，导入镜像后即可实库联调 |
| **安装包构建（1.0.0）** | ✅ 已出包 | 已生成 `WYL-DB-1.0.0-mac-arm64.{dmg,zip}`、`mac-x64.{dmg,zip}` 与 `windows-x64-setup.exe`（Windows 实机安装验收待补） |

### 本地体验命令

```bash
# 1. 安装依赖
npm install

# 2. 启动本地隔离 MySQL 8.0 测试库（127.0.0.1:13306）
npm run db:up

# 3. 构建并启动桌面客户端
npm run build && npm run desktop

# 4. 运行单元测试与驱动探针
npm test
npm run probe
```

> [!TIP]
> 安装包和 `SHA256SUMS` 位于 [GitHub Releases](https://github.com/wyl1924/wyl-db/releases/tag/v1.0.0)。使用内置 JDBC 驱动时需本机安装 Java 8 及以上运行环境。
