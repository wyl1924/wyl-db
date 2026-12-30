# WYL DB 1.0.0: A Desktop Database Client with Ready-to-Use Drivers

[简体中文](README.md) | [English](README.en.md)

## Download WYL DB 1.0.0

| Platform | Download |
| --- | --- |
| macOS Apple Silicon (ARM64) | [DMG](https://github.com/wyl1924/wyl-db/releases/download/v1.0.0/WYL-DB-1.0.0-mac-arm64.dmg) · [ZIP](https://github.com/wyl1924/wyl-db/releases/download/v1.0.0/WYL-DB-1.0.0-mac-arm64.zip) |
| macOS Intel (x64) | [DMG](https://github.com/wyl1924/wyl-db/releases/download/v1.0.0/WYL-DB-1.0.0-mac-x64.dmg) · [ZIP](https://github.com/wyl1924/wyl-db/releases/download/v1.0.0/WYL-DB-1.0.0-mac-x64.zip) |
| Windows (x64) | [Installer EXE](https://github.com/wyl1924/wyl-db/releases/download/v1.0.0/WYL-DB-1.0.0-windows-x64-setup.exe) |

[All releases](https://github.com/wyl1924/wyl-db/releases) · [SHA256 checksums](https://github.com/wyl1924/wyl-db/releases/download/v1.0.0/SHA256SUMS)

Development and database modernization projects often need to move beyond MySQL while continuing to work with it. Teams may also need to connect to Dameng DM8, KingbaseES, or XuguDB.

WYL DB brings these workflows into a lightweight, Chinese-friendly desktop client. Built with Electron 45.8, React 19, Vite 8, and TypeScript 7, it uses both native Node drivers and a dependency-free Java JDBC sidecar. Packages are available for macOS (ARM64 and x64) and Windows (x64).

---

## 1. One workspace for four databases

The left side contains a compact toolbar and a connection tree grouped by environment (production, test, and development). The center holds tabbed workspaces, and the right side has a collapsible object inspector. Database badges (`My`, `DM`, `KB`, `XG`) and status dots distinguish connections at a glance.

![WYL DB workspace overview](docs/images/01-home-connections.png)

> [!NOTE]
> The screenshots show a live connection to local Docker MySQL 8.0.46 using the Chinese test databases `wyl_test` and `wyl_test_target`. The DM8, KingbaseES, and XuguDB cards are offline example configurations.

---

## 2. Bundled drivers and a local credential vault

The `drivers/` directory includes native Node drivers and ten official JDBC JARs. When creating or editing a connection, choose a driver or version from the list. Custom JAR paths and local Node drivers such as `XuguDB-NodeJS` are also supported.

| Database | Native Node driver | Bundled JDBC JARs (local Java 8+ required) |
| --- | --- | --- |
| **MySQL** | `mysql2` (default) | `mysql-connector-j-9.6.0.jar`, `8.0.33.jar` |
| **Dameng DM8** | `dmdb` (default) | `DmJdbcDriver18-8.1.3.140.jar`, `8.1.2.79.jar` |
| **KingbaseES** | `pg` (default) | `kingbase8-9.0.1.jar`, `9.0.0.jar`, `8.6.0.jar` |
| **XuguDB** | Custom path supported | `xugu-jdbc-12.3.9.jar` (default), `12.3.7.jar`, `12.3.4.jar` |

![New connection dialog with database, driver, credential and connection options](docs/images/02-connection-modal.png)

Under **Preferences → Database driver runtime diagnostics**, the client checks native Node drivers and the local Java environment, and lists bundled JDBC versions and driver class names.

![Driver runtime diagnostics in preferences](docs/images/10-settings-drivers.png)

Implementation details:

- **Java JDBC sidecar:** [JdbcBridge.java](desktop/jdbc/JdbcBridge.java) compiles to Java 8 bytecode (compatible with JDK 8, 11, 17, 21 and later) and communicates with the Electron main process using UTF-8, line-delimited JSON over stdin and stdout without third-party Java libraries.
- **Credential vault:** [vault.mjs](desktop/vault.mjs) uses AES-256-GCM by default to store passwords and SSH passphrases. A separate 256-bit random key is stored in a `0600` file named `.vault.key`; writes use an atomic temporary file rename. Windows DPAPI / `safeStorage` switches are also reserved.
- **Connection export:** JSON exports omit all passwords and passphrases so connection lists can be shared with a team.
- **Connection controls:** Environment labels, read-only mode, SSH tunnels (password or private key), SSL, and an `allowPublicKeyRetrieval` retry option are available.

---

## 3. SQL workspace and object inspector

The query page has a lazy-loaded object tree on the left, a SQL editor with syntax highlighting and metadata completion in the center, a virtualized results grid below, and an object inspector on the right. The inspector puts **Browse Data / Design Table / Query 100 / Export CSV** above columns, primary keys, index and foreign key counts, and a full DDL preview.

![SQL query workspace with an aggregate JOIN, object tree and DDL preview](docs/images/03-query-tree-inspector.png)

- **Dialect-aware script splitting:** [split.mjs](desktop/db/dialects/split.mjs) handles MySQL `DELIMITER`, DM PL/SQL `BEGIN…END;` and standalone `/` terminators, and KingbaseES `$$…$$` function bodies.
- **Execution controls:** The client flags `DROP`, `TRUNCATE`, `ALTER`, and `UPDATE` / `DELETE` without `WHERE` for confirmation. It supports manual commit and rollback when autocommit is off, and warns before closing tabs with pending transactions.
- **Results and export:** Multiple result tabs, execution logs, and `EXPLAIN` plans are supported. Copy as TSV, CSV, INSERT, or Markdown; export as UTF-8 BOM CSV, Excel (SpreadsheetML `.xls`), JSON, or SQL.
- **History and snippets:** The client persists the latest 500 SQL statements with timing, affected row counts, and errors, and includes common diagnostic snippets.

Dark and light themes are available, along with a high contrast text option.

![SQL workspace in the light theme](docs/images/11-query-light-theme.png)

---

## 4. Data editing and visual table design

Double-click a table or select **Browse Data** in the inspector to open paginated data editing. The view supports `WHERE` filters, `ORDER BY` sorting, `Cmd/Ctrl+N` for NULL, full JSON and large field inspection, CSV column mapping, and multiple export formats. Changes are staged locally so the generated SQL can be reviewed before submission. Tables without primary keys automatically become read-only with an explanation.

![Data editor with Chinese text, JSON and NULL values](docs/images/04-data-editor.png)

The visual table designer covers columns, indexes, foreign keys, options, and check constraints. It preserves values such as `BIT(1)` defaults (`b'0'`), reserved column names such as `order`, and Chinese comments. **Preview SQL** lets you review the target dialect's `CREATE` or `ALTER` statements before execution.

![Visual table designer for t_order](docs/images/05-table-designer.png)

---

## 5. Schema comparison and dependency-ordered synchronization

[diff.mjs](desktop/db/diff.mjs) compares tables, views, sequences, functions, procedures, and triggers within or across MySQL, DM8, KingbaseES, and XuguDB. Cross-database comparisons use normalized semantic type signatures and can ignore case or comment differences.

A live comparison of `wyl_test` and `wyl_test_target` identified three new objects (`t_no_pk_log`, `t_order`, `v_customer_orders`) and one changed object (`t_customer`, including column width changes, new columns, and the extra target column `legacy_flag`). It generated 12 synchronization statements ordered by foreign key dependencies. Select objects to export a `.sql` file or execute against the target.

![Schema comparison with differences and ordered synchronization scripts](docs/images/06-schema-compare.png)

---

## 6. Cross-database migration with resumable progress and validation

The migration engine ([migrate.mjs](desktop/db/migrate.mjs) and [typeMap.mjs](desktop/db/dialects/typeMap.mjs)) follows five steps: select source and target, select tables, review type mappings and DDL, run migration, and review the validation report.

![Migration wizard showing editable type mappings and target DDL](docs/images/07-migrate-mapping.png)

- **Type mapping and warnings:** Examples include MySQL `TINYINT(1)` to DM8 `BIT` and `BIGINT UNSIGNED` to `DECIMAL(20,0)`. If the target DM instance has `LENGTH_IN_CHAR=0`, the client suggests increasing byte lengths for `VARCHAR` to avoid truncating Chinese text.
- **Raw data path:** Driver `opts.raw` mode preserves original bytes for `BIT`, `BLOB`, and `JSON` rather than using formatted display values.
- **Deferred foreign keys and checkpoints:** Tables are created in dependency order, foreign keys are added after data is written, and identity or sequence values are reset. For tables with primary keys, cursor-based batches and persisted checkpoints allow resuming after interruption without duplicate writes.
- **Validation and reports:** Compare row counts and sampled SHA-256 checksums, then export a Markdown or HTML migration report.

---

## 7. Primary key data comparison and logical backup

The data comparison module can match tables across databases or compare individual tables row by row using primary keys. Missing target tables and tables without primary keys are marked as skipped with a reason. In the example, `t_customer` has one matching row, two inserts, one update, and one deletion. The client generates categorized `INSERT`, `UPDATE`, and `DELETE` statements that can be copied or selected for execution.

![Data comparison with grouped synchronization statements](docs/images/08-data-compare.png)

The **Logical Backup and Restore** tab streams a UTF-8 `.sql` file containing table DDL and data, optionally including `DROP` statements and views. The dialect splitter restores statements with error handling.

---

## 8. Users and privileges across four databases

Version 1.0.0 includes a dedicated user and privilege management module ([users.mjs](desktop/db/users.mjs) and [UsersView.tsx](src/views/UsersView.tsx)). It adapts MySQL `SHOW GRANTS`, DM `DBA_*_PRIVS`, KingbaseES `pg_roles` / `aclexplode`, and XuguDB's user privilege model.

![User management with account status, roles and privilege tags](docs/images/09-users-management.png)

- **Account list:** Search accounts and distinguish system users, the current login, administrators or DBAs, and locked accounts. System accounts can be hidden.
- **Structured privileges and SQL:** View scope (global, database, schema, table, or role), target objects, privilege tags, and grant options alongside the original SQL. Grant or revoke privileges by scope.
- **Password masking:** `redactPasswordSql` replaces passwords with `'******'` in previews, logs, and prompts for user creation and password changes.

---

## 9. Architecture overview

```mermaid
flowchart LR
  subgraph Renderer["Renderer (React 19 + TypeScript 7)"]
    UI["Query / Data / Table Design / Users / Compare / Migrate / Backup"]
  end

  subgraph Bridge["Process boundary"]
    Preload["Sandboxed preload bridge (preload.cjs)\ncontextIsolation + sandbox: true"]
  end

  subgraph Main["Electron main process (desktop/main.mjs)"]
    IPC["IPC routing and read-only checks"]
    Store["store.mjs (settings / history / snippets)"]
    Vault["vault.mjs (AES-256-GCM)"]
    Engines["Engines: diff / migrate / dataCompare / backup / users"]
    Dialects["Dialects: mysql / dm / kingbase / xugu\n(split / ddl / typeMap)"]
  end

  subgraph Drivers["Driver layer"]
    NodeDrv["Native Node: mysql2 / dmdb / pg"]
    JdbcSidecar["JdbcBridge.java (Java 8+ NDJSON)"]
    Jars["10 bundled official JDBC JARs"]
  end

  UI --> Preload --> IPC
  IPC --> Store
  IPC --> Vault
  IPC --> Engines --> Dialects
  Engines --> NodeDrv
  Engines --> JdbcSidecar --> Jars
```

The renderer enables `contextIsolation: true`, `nodeIntegration: false`, and `sandbox: true`. File access, network communication, SSH tunnels, and child process scheduling go through the controlled `window.WylDesktop` IPC channel.

---

## 10. Verification status and getting started

| Area | Status | Details |
| --- | --- | --- |
| **Unit tests** | 13/13 passed | Dialect parsing, script splitting, execution checks, four-database DDL/ALTER, bidirectional type mapping, cross-dialect diff, data comparison, transfer masking, privilege SQL, and password masking |
| **Live MySQL 8.0.46** | End-to-end passed | Chinese Docker fixtures on port 13306 cover metadata, schema comparison, synchronization ordering, data comparison, migration with SHA-256 checksums, and backup/restore |
| **Bundled JDBC drivers** | 10/10 loaded | All bundled MySQL, DM, KingbaseES, and XuguDB JARs loaded through `JdbcBridge` |
| **Live DM8 / KingbaseES / XuguDB** | Licensed instances pending | `docker/docker-compose.yml` reserves `--profile dm / kingbase / xugu` for use with authorized images |
| **1.0.0 packages** | Built | macOS ARM64 and x64 DMG/ZIP, and Windows x64 setup EXE; Windows installation verification remains pending |

### Run locally

```bash
# 1. Install dependencies
npm install

# 2. Start the local MySQL 8.0 test database (127.0.0.1:13306)
npm run db:up

# 3. Build and start the desktop client
npm run build && npm run desktop

# 4. Run unit tests and driver probes
npm test
npm run probe
```

> [!TIP]
> Installers and `SHA256SUMS` are available on [GitHub Releases](https://github.com/wyl1924/wyl-db/releases/tag/v1.0.0). Local Java 8 or later is required when using bundled JDBC drivers.
