import { app, BrowserWindow, dialog, ipcMain, safeStorage } from 'electron'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { backupToSqlFile, restoreFromSqlFile } from './db/backup.mjs'
import { compareDatabaseData, compareTableData } from './db/dataCompare.mjs'
import { createNamespaceSql, dropObjectSql, generateAlterTableSql, generateCreateTableSql, pageSql } from './db/dialects/ddl.mjs'
import { qualifyTable, quoteIdent } from './db/dialects/index.mjs'
import { classifySqlSafety, splitStatements, statementAtLine } from './db/dialects/split.mjs'
import { mapColumnType } from './db/dialects/typeMap.mjs'
import { buildSyncScript, compareSchemas } from './db/diff.mjs'
import { probeDriverPackages } from './db/drivers/index.mjs'
import { getJavaSummary, listAllDrivers } from './db/drivers/registry.mjs'
import { buildMigrationPlan, runMigration } from './db/migrate.mjs'
import { createSessionManager } from './db/sessionManager.mjs'
import { createAppStore, exportSanitizedConnections } from './db/store.mjs'
import { exportRowsToFile, exportTableToCsvStream, importCsvToTable, previewCsvFile } from './db/transfer.mjs'
import {
  buildAlterUserSql,
  buildCreateUserSql,
  buildDropUserSql,
  buildGrantRevokeSql,
  getUserDetail,
  listUsers,
  redactPasswordSql,
} from './db/users.mjs'
import { errorMessage } from './db/values.mjs'
import { createSecretVault } from './vault.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const isMac = process.platform === 'darwin'
const appPage = pathToFileURL(path.join(__dirname, '..', 'dist', 'index.html')).href
const devUrl = !app.isPackaged && process.env.WYL_DEV_URL

let mainWindow = null
/** @type {ReturnType<typeof createAppStore>} */
let appStore
/** @type {ReturnType<typeof createSecretVault>} */
let vault
/** @type {ReturnType<typeof createSessionManager>} */
let mgr
/** @type {Map<string, AbortController>} */
const activeJobs = new Map()

function emit(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('wyl:event', payload)
  }
}

function isAppPage(url) {
  if (devUrl && url.startsWith(devUrl)) return true
  return url.startsWith(appPage)
}

function secretKey(profileId, kind = 'db') {
  return `wyl-db:${kind}:${profileId}`
}

async function resolveSecrets(profile, inputSecrets = {}) {
  let password = inputSecrets.password
  if (password === undefined && profile.rememberPassword) {
    password = (await vault.get(secretKey(profile.id, 'db'))) ?? ''
  }
  let sshPassword = inputSecrets.sshPassword
  if (sshPassword === undefined && profile.ssh?.enabled && profile.ssh.authMethod === 'password') {
    sshPassword = (await vault.get(secretKey(profile.id, 'ssh'))) ?? ''
  }
  let sshPassphrase = inputSecrets.sshPassphrase
  if (sshPassphrase === undefined && profile.ssh?.enabled && profile.ssh.authMethod === 'key') {
    sshPassphrase = (await vault.get(secretKey(profile.id, 'ssh-passphrase'))) ?? undefined
  }
  return {
    password: password ?? '',
    sshPassword: sshPassword ?? '',
    sshPassphrase,
  }
}

/** @type {Record<string, (params: any) => Promise<any>>} */
const handlers = {
  async 'app:info'() {
    return {
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      electron: process.versions.electron,
      node: process.versions.node,
      isPackaged: app.isPackaged,
    }
  },
  async 'app:probeDrivers'() {
    return probeDriverPackages()
  },
  async 'app:listDrivers'() {
    return { drivers: listAllDrivers(), java: getJavaSummary() }
  },
  async 'window:action'({ action }) {
    if (!mainWindow) return false
    if (action === 'minimize') mainWindow.minimize()
    else if (action === 'maximize') mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize()
    else if (action === 'close') mainWindow.close()
    return true
  },

  // ---------- Store & Connections (D01) ----------
  async 'store:load'() {
    const state = await appStore.load()
    // Mark which profiles have stored passwords without revealing secrets.
    const withHasSecret = await Promise.all(
      state.connections.map(async c => ({
        ...c,
        hasStoredPassword: c.rememberPassword ? await vault.has(secretKey(c.id, 'db')) : false,
      })),
    )
    return { ...state, connections: withHasSecret, liveSessions: mgr.list() }
  },
  async 'store:savePreferences'({ patch }) {
    return appStore.update(s => ({ ...s, preferences: { ...s.preferences, ...(patch || {}) } }))
  },
  async 'store:saveGroup'({ group }) {
    return appStore.update(s => {
      const idx = s.groups.findIndex(g => g.id === group.id)
      const next = [...s.groups]
      if (idx >= 0) next[idx] = group
      else next.push({ ...group, id: group.id || randomUUID() })
      return { ...s, groups: next }
    })
  },
  async 'store:toggleFavorite'({ connectionId }) {
    return appStore.update(s => {
      const favs = new Set(s.favorites || [])
      if (favs.has(connectionId)) favs.delete(connectionId)
      else favs.add(connectionId)
      return { ...s, favorites: [...favs] }
    })
  },
  async 'store:saveConnection'({ profile, password, sshPassword, sshPassphrase }) {
    const id = profile.id || randomUUID()
    const clean = {
      id,
      name: String(profile.name || '').trim() || `${profile.host}:${profile.port}`,
      kind: profile.kind,
      groupId: profile.groupId || 'dev',
      host: String(profile.host || '').trim(),
      port: Number(profile.port) || ({ mysql: 3306, dm: 5236, kingbase: 54321, xugu: 5138 }[profile.kind] ?? 3306),
      username: String(profile.username || '').trim(),
      database: String(profile.database || '').trim(),
      driverPath: String(profile.driverPath || '').trim() || undefined,
      readOnly: !!profile.readOnly,
      rememberPassword: !!profile.rememberPassword,
      ssl: !!profile.ssl,
      allowPublicKeyRetrieval: !!profile.allowPublicKeyRetrieval,
      ssh: profile.ssh?.enabled
        ? {
            enabled: true,
            host: String(profile.ssh.host || '').trim(),
            port: Number(profile.ssh.port) || 22,
            username: String(profile.ssh.username || '').trim(),
            authMethod: profile.ssh.authMethod === 'key' ? 'key' : 'password',
            privateKeyPath: String(profile.ssh.privateKeyPath || '').trim(),
          }
        : undefined,
      createdAt: profile.createdAt || new Date().toISOString(),
    }
    if (clean.rememberPassword && password !== undefined) {
      if (String(password).length > 0) await vault.save(secretKey(id, 'db'), String(password))
      else await vault.remove(secretKey(id, 'db'))
    } else if (!clean.rememberPassword) {
      await vault.remove(secretKey(id, 'db'))
    }
    if (clean.ssh?.enabled && sshPassword !== undefined && sshPassword !== '') {
      await vault.save(secretKey(id, 'ssh'), String(sshPassword))
    }
    if (clean.ssh?.enabled && sshPassphrase !== undefined && sshPassphrase !== '') {
      await vault.save(secretKey(id, 'ssh-passphrase'), String(sshPassphrase))
    }
    await appStore.update(s => {
      const idx = s.connections.findIndex(c => c.id === id)
      const next = [...s.connections]
      if (idx >= 0) next[idx] = clean
      else next.push(clean)
      return { ...s, connections: next }
    })
    return { ...clean, hasStoredPassword: clean.rememberPassword ? await vault.has(secretKey(id, 'db')) : false }
  },
  async 'store:deleteConnection'({ id }) {
    await vault.remove(secretKey(id, 'db'))
    await vault.remove(secretKey(id, 'ssh'))
    await vault.remove(secretKey(id, 'ssh-passphrase'))
    return appStore.update(s => ({
      ...s,
      connections: s.connections.filter(c => c.id !== id),
      favorites: (s.favorites || []).filter(f => f !== id),
    }))
  },
  async 'store:exportConnections'() {
    const state = await appStore.load()
    const payload = exportSanitizedConnections(state.connections, state.groups)
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: '导出连接配置（不含密码）',
      defaultPath: 'wyl-db-connections.json',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    })
    if (canceled || !filePath) return { canceled: true }
    await writeFile(filePath, JSON.stringify(payload, null, 2), 'utf8')
    return { canceled: false, filePath, count: payload.connections.length }
  },
  async 'store:importConnections'() {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '导入连接配置',
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }],
    })
    if (canceled || !filePaths[0]) return { canceled: true }
    const data = JSON.parse(await readFile(filePaths[0], 'utf8'))
    const incoming = Array.isArray(data.connections) ? data.connections : []
    const incomingGroups = Array.isArray(data.groups) ? data.groups : []
    let added = 0
    await appStore.update(s => {
      const groupIds = new Set(s.groups.map(g => g.id))
      const groups = [...s.groups]
      for (const g of incomingGroups) {
        if (g.id && !groupIds.has(g.id)) {
          groups.push(g)
          groupIds.add(g.id)
        }
      }
      const existingKeys = new Set(s.connections.map(c => `${c.kind}:${c.host}:${c.port}:${c.username}:${c.database || ''}`))
      const connections = [...s.connections]
      for (const c of incoming) {
        const key = `${c.kind}:${c.host}:${c.port}:${c.username}:${c.database || ''}`
        if (!c.host || !c.kind || existingKeys.has(key)) continue
        existingKeys.add(key)
        connections.push({ ...c, id: randomUUID(), rememberPassword: false, createdAt: new Date().toISOString() })
        added++
      }
      return { ...s, groups, connections }
    })
    return { canceled: false, added, skipped: incoming.length - added }
  },
  async 'store:saveSnippet'({ snippet }) {
    return appStore.update(s => {
      const list = [...(s.snippets || [])]
      const id = snippet.id || randomUUID()
      const entry = { ...snippet, id }
      const idx = list.findIndex(x => x.id === id)
      if (idx >= 0) list[idx] = entry
      else list.unshift(entry)
      return { ...s, snippets: list }
    })
  },
  async 'store:deleteSnippet'({ id }) {
    return appStore.update(s => ({ ...s, snippets: (s.snippets || []).filter(x => x.id !== id) }))
  },
  async 'store:clearHistory'() {
    return appStore.update(s => ({ ...s, history: [] }))
  },

  // ---------- Sessions (D01) ----------
  async 'session:test'({ profile, password, sshPassword, sshPassphrase }) {
    const secrets = await resolveSecrets(profile, { password, sshPassword, sshPassphrase })
    return mgr.test(profile, secrets.password, secrets)
  },
  async 'session:open'({ profileId, password, sshPassword, sshPassphrase, databaseOverride }) {
    const state = await appStore.load()
    const profile = state.connections.find(c => c.id === profileId)
    if (!profile) throw new Error('连接配置不存在')
    const secrets = await resolveSecrets(profile, { password, sshPassword, sshPassphrase })
    return mgr.open(profile, secrets.password, { ...secrets, databaseOverride })
  },
  async 'session:close'({ sessionId }) {
    await mgr.close(sessionId)
    return { ok: true }
  },
  async 'session:use'({ sessionId, database, schema }) {
    return mgr.useContext(sessionId, { database, schema })
  },
  async 'session:setAutoCommit'({ sessionId, enabled }) {
    return mgr.setAutoCommit(sessionId, !!enabled)
  },
  async 'session:commit'({ sessionId }) {
    return mgr.commit(sessionId)
  },
  async 'session:rollback'({ sessionId }) {
    return mgr.rollback(sessionId)
  },

  // ---------- Metadata & Object Explorer (D02–D03) ----------
  async 'meta:listCatalogs'({ sessionId }) {
    const s = mgr.requireSession(sessionId)
    return s.dialect.listCatalogs(s.conn)
  },
  async 'meta:listSchemas'({ sessionId, catalog }) {
    const s = mgr.requireSession(sessionId)
    return s.dialect.listSchemas(s.conn, catalog)
  },
  async 'meta:listObjects'({ sessionId, catalog, schema, type }) {
    const s = mgr.requireSession(sessionId)
    return s.dialect.listObjects(s.conn, { catalog, schema, type })
  },
  async 'meta:readTable'({ sessionId, catalog, schema, name }) {
    const s = mgr.requireSession(sessionId)
    return s.dialect.readTable(s.conn, { catalog, schema, name })
  },
  async 'meta:objectDdl'({ sessionId, catalog, schema, name, type }) {
    const s = mgr.requireSession(sessionId)
    return s.dialect.objectDdl(s.conn, { catalog, schema, name, type })
  },
  async 'meta:autocompleteSchema'({ sessionId, catalog, schema }) {
    const s = mgr.requireSession(sessionId)
    const tables = await s.dialect.listObjects(s.conn, { catalog, schema, type: 'table' }).catch(() => [])
    const views = await s.dialect.listObjects(s.conn, { catalog, schema, type: 'view' }).catch(() => [])
    /** @type {Record<string, string[]>} */
    const columnsByTable = {}
    for (const t of tables.slice(0, 60)) {
      const meta = await s.dialect.readTable(s.conn, { catalog, schema, name: t.name }).catch(() => null)
      if (meta) columnsByTable[t.name] = meta.columns.map(c => c.name)
    }
    return { tables: tables.map(t => t.name), views: views.map(v => v.name), columnsByTable }
  },

  // ---------- SQL Execution (D04–D06, D11) ----------
  async 'sql:split'({ script, kind }) {
    return splitStatements(script, kind)
  },
  async 'sql:classify'({ sql }) {
    return classifySqlSafety(sql)
  },
  async 'sql:runScript'({ sessionId, script, mode = 'all', cursorLine = 1, maxRows = 50000, confirmDangerous = false }) {
    const s = mgr.requireSession(sessionId)
    const stmts =
      mode === 'current'
        ? [statementAtLine(script, s.profile.kind, cursorLine)].filter(Boolean)
        : splitStatements(script, s.profile.kind)
    if (!stmts.length) return { results: [], blocked: false }

    // Enforce read-only connection & dangerous statement safety gate.
    const classifications = stmts.map(st => ({ st, cls: classifySqlSafety(st.sql) }))
    if (s.profile.readOnly) {
      const write = classifications.find(x => x.cls.kind === 'dml' || x.cls.kind === 'ddl')
      if (write) {
        return {
          results: [],
          blocked: true,
          reason: '当前连接已设为只读，禁止执行写入或结构修改语句。',
          sql: write.st.sql,
        }
      }
    }
    if (!confirmDangerous) {
      const dangerous = classifications.filter(x => x.cls.dangerous)
      if (dangerous.length) {
        return {
          results: [],
          blocked: true,
          requireConfirm: true,
          reasons: [...new Set(dangerous.flatMap(d => d.cls.reasons))],
          sql: dangerous.map(d => d.st.sql).join(';\n'),
        }
      }
    }

    const results = []
    for (const { st, cls } of classifications) {
      try {
        const res = await s.conn.query(st.sql, [], { maxRows, autoCommit: s.autoCommit })
        if (!s.autoCommit && cls.kind === 'dml') s.inTransaction = true
        results.push({ ...res, sql: st.sql, startLine: st.startLine })
        await appStore.appendHistory({
          id: randomUUID(),
          profileId: s.profile.id,
          profileName: s.profile.name,
          kind: s.profile.kind,
          database: s.activeDatabase || s.activeSchema,
          sql: st.sql.slice(0, 1200),
          durationMs: res.durationMs,
          rows: res.affected ?? res.rows.length,
          ok: true,
          executedAt: new Date().toISOString(),
        })
      } catch (err) {
        const msg = errorMessage(err)
        results.push({ columns: [], rows: [], affected: null, truncated: false, durationMs: 0, sql: st.sql, startLine: st.startLine, error: msg })
        await appStore.appendHistory({
          id: randomUUID(),
          profileId: s.profile.id,
          profileName: s.profile.name,
          kind: s.profile.kind,
          database: s.activeDatabase || s.activeSchema,
          sql: st.sql.slice(0, 1200),
          durationMs: 0,
          rows: 0,
          ok: false,
          error: msg,
          executedAt: new Date().toISOString(),
        })
        break
      }
    }
    return { results, blocked: false, inTransaction: s.inTransaction }
  },
  async 'sql:cancel'({ sessionId }) {
    const s = mgr.requireSession(sessionId)
    await s.conn.cancel()
    return { ok: true }
  },
  async 'sql:explain'({ sessionId, sql }) {
    const s = mgr.requireSession(sessionId)
    const clean = sql.replace(/;\s*$/, '')
    const explainSql = s.profile.kind === 'mysql' ? `EXPLAIN ${clean}` : s.profile.kind === 'kingbase' ? `EXPLAIN ${clean}` : `EXPLAIN ${clean}`
    return s.conn.query(explainSql)
  },

  // ---------- Table Data Browse & Inline Edit (D07) ----------
  async 'data:browse'({ sessionId, schema, table, offset = 0, limit = 200, where = '', orderBy = '' }) {
    const s = mgr.requireSession(sessionId)
    const kind = s.profile.kind
    const full = qualifyTable(kind, schema, table)
    const whereClause = where.trim() ? ` WHERE ${where.trim()}` : ''
    const orderClause = orderBy.trim() ? ` ORDER BY ${orderBy.trim()}` : ''
    const select = pageSql(`SELECT * FROM ${full}${whereClause}${orderClause}`, kind, offset, limit)
    const [res, cnt] = await Promise.all([
      s.conn.query(select, [], { maxRows: limit }),
      s.conn.query(`SELECT COUNT(*) FROM ${full}${whereClause}`).catch(() => null),
    ])
    return { ...res, totalRows: cnt ? Number(cnt.rows[0]?.[0] ?? 0) : null, sql: select }
  },
  async 'data:previewEdits'(params) {
    return mgr.buildDataEditSql(params.sessionId, params)
  },
  async 'data:applyEdits'(params) {
    const s = mgr.requireSession(params.sessionId)
    if (s.profile.readOnly) throw new Error('当前连接为只读模式，不允许修改数据')
    const stmts = mgr.buildDataEditSql(params.sessionId, params)
    for (const sql of stmts) {
      await s.conn.query(sql, [], { autoCommit: s.autoCommit })
    }
    if (!s.autoCommit && stmts.length) s.inTransaction = true
    return { applied: stmts.length, statements: stmts, inTransaction: s.inTransaction }
  },

  // ---------- Table Designer & Namespace Management (D08–D10) ----------
  async 'ddl:previewCreateTable'({ table, targetKind, targetSchema }) {
    return generateCreateTableSql(table, targetKind, { targetSchema })
  },
  async 'ddl:previewAlterTable'({ from, to, targetKind, targetSchema }) {
    return generateAlterTableSql(from, to, targetKind, { targetSchema })
  },
  async 'ddl:previewCreateNamespace'({ kind, name, level, charset, collation }) {
    return createNamespaceSql(kind, { name, level, charset, collation })
  },
  async 'ddl:previewDropObject'({ kind, schema, name, type }) {
    return dropObjectSql(kind, { schema, name, type })
  },
  async 'ddl:execute'({ sessionId, statements }) {
    const s = mgr.requireSession(sessionId)
    if (s.profile.readOnly) throw new Error('当前连接为只读模式，禁止执行 DDL')
    const log = []
    for (const sql of statements) {
      const r = await s.conn.query(sql)
      log.push({ sql, ok: true, durationMs: r.durationMs })
    }
    return { ok: true, log }
  },
  async 'ddl:truncateTable'({ sessionId, schema, name }) {
    const s = mgr.requireSession(sessionId)
    if (s.profile.readOnly) throw new Error('当前连接为只读模式，禁止清空表')
    const sql = `TRUNCATE TABLE ${qualifyTable(s.profile.kind, schema, name)}`
    await s.conn.query(sql)
    return { ok: true, sql }
  },
  async 'ddl:quote'({ kind, name }) {
    return quoteIdent(kind, name)
  },
  async 'ddl:mapType'({ srcType, srcKind, dstKind, dstInfo }) {
    return mapColumnType(srcType, srcKind, dstKind, { dstInfo })
  },

  // ---------- Schema Compare & Sync (D13–D14) ----------
  async 'diff:compareSchemas'({ srcSessionId, srcCatalog, srcSchema, dstSessionId, dstCatalog, dstSchema, types, ignoreCase, ignoreComments }) {
    const src = mgr.requireSession(srcSessionId)
    const dst = mgr.requireSession(dstSessionId)
    return compareSchemas({
      srcConn: src.conn,
      srcDialect: src.dialect,
      srcInfo: src.info,
      srcCatalog,
      srcSchema,
      dstConn: dst.conn,
      dstDialect: dst.dialect,
      dstInfo: dst.info,
      dstCatalog,
      dstSchema,
      types,
      ignoreCase,
      ignoreComments,
      onProgress: message => emit({ type: 'diff-progress', message }),
    })
  },
  async 'diff:buildSyncScript'({ items, selectedKeys, dstKind, dstSchema, crossDialect, dstInfo, srcInfo }) {
    return buildSyncScript(items, selectedKeys, { dstKind, dstSchema, crossDialect, dstInfo, srcInfo })
  },
  async 'diff:executeSync'({ dstSessionId, statements }) {
    const dst = mgr.requireSession(dstSessionId)
    if (dst.profile.readOnly) throw new Error('目标连接为只读模式，禁止执行同步脚本')
    const logs = []
    for (const sql of statements) {
      if (sql.trim().startsWith('/*')) {
        logs.push({ sql: sql.slice(0, 120), ok: true, skipped: true, message: '已跳过需人工改写的注释块' })
        continue
      }
      try {
        const r = await dst.conn.query(sql)
        logs.push({ sql, ok: true, durationMs: r.durationMs })
      } catch (err) {
        logs.push({ sql, ok: false, error: errorMessage(err) })
      }
    }
    return { logs, failed: logs.filter(l => !l.ok).length }
  },

  // ---------- Migration & Validation (D15–D16) ----------
  async 'migrate:plan'({ srcSessionId, srcCatalog, srcSchema, dstSessionId, dstSchema, tableNames }) {
    const src = mgr.requireSession(srcSessionId)
    const dst = mgr.requireSession(dstSessionId)
    return buildMigrationPlan({
      srcConn: src.conn,
      srcDialect: src.dialect,
      srcInfo: src.info,
      srcCatalog,
      srcSchema,
      dstDialect: dst.dialect,
      dstInfo: dst.info,
      dstSchema,
      tableNames,
    })
  },
  async 'migrate:run'({ jobId, resume, srcSessionId, srcCatalog, srcSchema, dstSessionId, dstCatalog, dstSchema, tables, batchSize, dropExisting, addForeignKeys, validateChecksum }) {
    const src = mgr.requireSession(srcSessionId)
    const dst = mgr.requireSession(dstSessionId)
    if (dst.profile.readOnly) throw new Error('目标连接为只读模式，禁止执行迁移')
    const id = jobId || `mig-${Date.now()}`
    const controller = new AbortController()
    activeJobs.set(id, controller)
    try {
      return await runMigration({
        jobId: id,
        checkpointDir: path.join(app.getPath('userData'), 'checkpoints'),
        resume: !!resume,
        srcConn: src.conn,
        srcDialect: src.dialect,
        srcInfo: src.info,
        srcCatalog,
        srcSchema,
        dstConn: dst.conn,
        dstDialect: dst.dialect,
        dstInfo: dst.info,
        dstCatalog,
        dstSchema,
        tables,
        batchSize,
        dropExisting,
        addForeignKeys,
        validateChecksum,
        signal: controller.signal,
        onProgress: evt => emit({ type: 'migrate-progress', jobId: id, ...evt }),
      })
    } finally {
      activeJobs.delete(id)
    }
  },
  async 'job:cancel'({ jobId }) {
    const c = activeJobs.get(jobId)
    if (c) c.abort()
    return { ok: !!c }
  },

  // ---------- Data Compare (D17) ----------
  async 'dataCompare:run'({ srcSessionId, srcSchema, srcTable, dstSessionId, dstSchema, dstTable, pkColumns, columns, maxRows }) {
    const src = mgr.requireSession(srcSessionId)
    const dst = mgr.requireSession(dstSessionId)
    return compareTableData({
      srcConn: src.conn,
      srcKind: src.profile.kind,
      srcSchema,
      srcTable,
      dstConn: dst.conn,
      dstKind: dst.profile.kind,
      dstSchema,
      dstTable,
      pkColumns,
      columns,
      maxRows,
    })
  },
  async 'dataCompare:runDb'({ srcSessionId, srcCatalog, srcSchema, dstSessionId, dstCatalog, dstSchema, tableNames, dstTableOverride, ignoreCase, maxRows }) {
    const src = mgr.requireSession(srcSessionId)
    const dst = mgr.requireSession(dstSessionId)
    return compareDatabaseData({
      srcConn: src.conn,
      srcDialect: src.dialect,
      srcCatalog,
      srcSchema,
      dstConn: dst.conn,
      dstDialect: dst.dialect,
      dstCatalog,
      dstSchema,
      tableNames,
      dstTableOverride,
      ignoreCase,
      maxRows,
      onProgress: evt => emit({ type: 'data-compare-progress', ...evt }),
    })
  },

  // ---------- Users & Privileges Management ----------
  async 'user:list'({ sessionId }) {
    const s = mgr.requireSession(sessionId)
    return listUsers(s.conn, s.profile.kind)
  },
  async 'user:detail'({ sessionId, name, host }) {
    const s = mgr.requireSession(sessionId)
    return getUserDetail(s.conn, s.profile.kind, { name, host })
  },
  async 'user:previewCreate'({ kind, input }) {
    return { statements: buildCreateUserSql(kind, input).map(redactPasswordSql) }
  },
  async 'user:create'({ sessionId, input }) {
    const s = mgr.requireSession(sessionId)
    if (s.profile.readOnly) throw new Error('当前连接为只读模式，禁止创建用户')
    const stmts = buildCreateUserSql(s.profile.kind, input)
    for (const sql of stmts) await s.conn.query(sql)
    return { ok: true, statements: stmts.map(redactPasswordSql) }
  },
  async 'user:previewAlter'({ kind, input }) {
    return { statements: buildAlterUserSql(kind, input).map(redactPasswordSql) }
  },
  async 'user:alter'({ sessionId, input }) {
    const s = mgr.requireSession(sessionId)
    if (s.profile.readOnly) throw new Error('当前连接为只读模式，禁止修改用户')
    const stmts = buildAlterUserSql(s.profile.kind, input)
    for (const sql of stmts) await s.conn.query(sql)
    return { ok: true, statements: stmts.map(redactPasswordSql) }
  },
  async 'user:previewDrop'({ kind, name, host, cascade }) {
    return { statements: buildDropUserSql(kind, { name, host, cascade }) }
  },
  async 'user:drop'({ sessionId, name, host, cascade }) {
    const s = mgr.requireSession(sessionId)
    if (s.profile.readOnly) throw new Error('当前连接为只读模式，禁止删除用户')
    const stmts = buildDropUserSql(s.profile.kind, { name, host, cascade })
    for (const sql of stmts) await s.conn.query(sql)
    return { ok: true, statements: stmts }
  },
  async 'user:previewGrantRevoke'({ kind, input }) {
    return { statements: buildGrantRevokeSql(kind, input) }
  },
  async 'user:grantRevoke'({ sessionId, input }) {
    const s = mgr.requireSession(sessionId)
    if (s.profile.readOnly) throw new Error('当前连接为只读模式，禁止变更权限')
    const stmts = buildGrantRevokeSql(s.profile.kind, input)
    for (const sql of stmts) await s.conn.query(sql)
    return { ok: true, statements: stmts }
  },

  // ---------- Import / Export & Backup / Restore (D12, D18) ----------
  async 'dialog:saveFile'({ title, defaultPath, filters }) {
    const res = await dialog.showSaveDialog(mainWindow, { title, defaultPath, filters })
    return res.canceled ? null : res.filePath
  },
  async 'dialog:openFile'({ title, filters }) {
    const res = await dialog.showOpenDialog(mainWindow, { title, filters, properties: ['openFile'] })
    return res.canceled ? null : res.filePaths[0] || null
  },
  async 'fs:writeText'({ filePath, content }) {
    await writeFile(filePath, content, 'utf8')
    return { ok: true, filePath }
  },
  async 'transfer:exportRows'(params) {
    return exportRowsToFile(params)
  },
  async 'transfer:exportTableCsv'({ sessionId, schema, tableName, filePath }) {
    const s = mgr.requireSession(sessionId)
    return exportTableToCsvStream({
      conn: s.conn,
      kind: s.profile.kind,
      schema,
      tableName,
      filePath,
      onProgress: rows => emit({ type: 'transfer-progress', message: `已导出 ${tableName}: ${rows} 行` }),
    })
  },
  async 'transfer:previewCsv'({ filePath }) {
    return previewCsvFile(filePath)
  },
  async 'transfer:importCsv'({ sessionId, schema, tableName, filePath, hasHeader, mapping, emptyAsNull }) {
    const s = mgr.requireSession(sessionId)
    if (s.profile.readOnly) throw new Error('当前连接为只读模式，禁止导入数据')
    return importCsvToTable({
      conn: s.conn,
      kind: s.profile.kind,
      schema,
      tableName,
      filePath,
      hasHeader,
      mapping,
      emptyAsNull,
      onProgress: info => emit({ type: 'transfer-progress', message: `导入中：成功 ${info.inserted}，失败 ${info.failed}` }),
    })
  },
  async 'backup:export'({ sessionId, catalog, schema, tableNames, filePath, includeDrop, includeSchema, includeData, includeViews }) {
    const s = mgr.requireSession(sessionId)
    return backupToSqlFile({
      conn: s.conn,
      dialect: s.dialect,
      catalog,
      schema,
      tableNames,
      filePath,
      includeDrop,
      includeSchema,
      includeData,
      includeViews,
      onProgress: evt => emit({ type: 'backup-progress', ...evt }),
    })
  },
  async 'backup:restore'({ sessionId, filePath, stopOnError }) {
    const s = mgr.requireSession(sessionId)
    if (s.profile.readOnly) throw new Error('当前连接为只读模式，禁止执行还原')
    const id = `rst-${Date.now()}`
    const controller = new AbortController()
    activeJobs.set(id, controller)
    try {
      return await restoreFromSqlFile({
        conn: s.conn,
        kind: s.profile.kind,
        filePath,
        stopOnError,
        signal: controller.signal,
        onProgress: evt => emit({ type: 'backup-progress', jobId: id, ...evt }),
      })
    } finally {
      activeJobs.delete(id)
    }
  },
}

ipcMain.handle('wyl:invoke', async (_event, method, params) => {
  const fn = handlers[method]
  if (!fn) throw new Error(`未知方法：${method}`)
  return fn(params || {})
})

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 620,
    backgroundColor: '#0e131b',
    title: 'WYL DB',
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    trafficLightPosition: isMac ? { x: 16, y: 19 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
    },
  })

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isAppPage(url)) event.preventDefault()
  })

  if (devUrl) mainWindow.loadURL(devUrl)
  else mainWindow.loadURL(appPage)
}

app.whenReady().then(() => {
  const dataDir = app.getPath('userData')
  appStore = createAppStore(dataDir)
  vault = createSecretVault(dataDir, { safeStorage, useOsKeychain: false })
  mgr = createSessionManager(emit)
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', async () => {
  await mgr?.closeAll().catch(() => {})
})

app.on('window-all-closed', () => {
  if (!isMac) app.quit()
})
