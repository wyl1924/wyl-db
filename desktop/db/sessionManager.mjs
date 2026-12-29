// @ts-check
import { randomUUID } from 'node:crypto'
import { getDialect, qualifyTable, quoteIdent } from './dialects/index.mjs'
import { formatLiteral } from './dialects/ddl.mjs'
import { connectDriver } from './drivers/index.mjs'
import { openSshTunnel } from './tunnel.mjs'
import { errorMessage } from './values.mjs'

/**
 * Manages live database sessions (driver connection + optional SSH tunnel + server info + tx state).
 * Supports per-query cancellation, read-only guards, and clean shutdown.
 *
 * @typedef {import('../../src/core/types.ts').ConnectionProfile} ConnectionProfile
 * @typedef {import('../../src/core/types.ts').ServerInfo} ServerInfo
 * @typedef {import('./dialects/index.mjs').Dialect} Dialect
 * @typedef {import('./drivers/index.mjs').DriverConnection} DriverConnection
 *
 * @typedef {Object} LiveSession
 * @property {string} id
 * @property {ConnectionProfile} profile
 * @property {DriverConnection} conn
 * @property {Dialect} dialect
 * @property {ServerInfo} info
 * @property {{ close: () => Promise<void> } | null} tunnel
 * @property {boolean} autoCommit
 * @property {boolean} inTransaction
 * @property {boolean} busy
 * @property {string} activeDatabase
 * @property {string} activeSchema
 */

/** @param {(event: any) => void} emit */
export function createSessionManager(emit) {
  /** @type {Map<string, LiveSession>} */
  const sessions = new Map()

  /**
   * @param {ConnectionProfile} profile
   * @param {string} password
   * @param {{ sshPassword?: string, sshPassphrase?: string, databaseOverride?: string }} [secrets]
   */
  async function open(profile, password, secrets = {}) {
    /** @type {{ host: string, port: number, close: () => Promise<void> } | null} */
    let tunnel = null
    let host = profile.host
    let port = Number(profile.port)
    try {
      if (profile.ssh?.enabled) {
        tunnel = await openSshTunnel({
          sshHost: profile.ssh.host,
          sshPort: profile.ssh.port,
          sshUsername: profile.ssh.username,
          authMethod: profile.ssh.authMethod,
          sshPassword: secrets.sshPassword,
          privateKeyPath: profile.ssh.privateKeyPath,
          passphrase: secrets.sshPassphrase,
          targetHost: profile.host,
          targetPort: port,
        })
        host = tunnel.host
        port = tunnel.port
      }

      const dbName = secrets.databaseOverride ?? profile.database
      const conn = await connectDriver({
        kind: profile.kind,
        host,
        port,
        username: profile.username,
        password,
        database: dbName || undefined,
        driverPath: profile.driverPath,
        ssl: profile.ssl,
        allowPublicKeyRetrieval: profile.allowPublicKeyRetrieval === true,
      })
      const dialect = getDialect(profile.kind)
      const info = await dialect.serverInfo(conn)
      const id = randomUUID()
      /** @type {LiveSession} */
      const sess = {
        id,
        profile,
        conn,
        dialect,
        info,
        tunnel,
        autoCommit: true,
        inTransaction: false,
        busy: false,
        activeDatabase: dbName || info.currentSchema || '',
        activeSchema:
          profile.kind === 'mysql'
            ? dbName || info.currentSchema || ''
            : info.currentSchema || (profile.kind === 'kingbase' ? 'public' : profile.username.toUpperCase()),
      }
      conn.onError(msg => {
        emit({ type: 'session-error', sessionId: id, message: msg })
      })
      sessions.set(id, sess)
      return serializeSession(sess)
    } catch (err) {
      await tunnel?.close().catch(() => {})
      throw new Error(errorMessage(err))
    }
  }

  /**
   * Test a connection without keeping it alive.
   * @param {ConnectionProfile} profile @param {string} password @param {{ sshPassword?: string, sshPassphrase?: string }} [secrets]
   */
  async function test(profile, password, secrets = {}) {
    const started = performance.now()
    const info = await open(profile, password, secrets)
    await close(info.sessionId)
    return { ok: true, latencyMs: Math.round(performance.now() - started), info: info.info }
  }

  /** @param {string} sessionId @returns {LiveSession} */
  function requireSession(sessionId) {
    const s = sessions.get(sessionId)
    if (!s) throw new Error('数据库会话未连接或已断开，请重新连接')
    return s
  }

  /** @param {string} sessionId */
  async function close(sessionId) {
    const s = sessions.get(sessionId)
    if (!s) return
    sessions.delete(sessionId)
    await s.conn.close().catch(() => {})
    await s.tunnel?.close().catch(() => {})
  }

  async function closeAll() {
    for (const id of [...sessions.keys()]) await close(id)
  }

  /** @param {LiveSession} s */
  function serializeSession(s) {
    return {
      sessionId: s.id,
      profileId: s.profile.id,
      kind: s.profile.kind,
      levels: s.dialect.levels,
      info: s.info,
      autoCommit: s.autoCommit,
      inTransaction: s.inTransaction,
      activeDatabase: s.activeDatabase,
      activeSchema: s.activeSchema,
    }
  }

  /** Switch active MySQL DB / DM schema / Kingbase search_path. */
  async function useContext(/** @type {string} */ sessionId, /** @type {{ database?: string, schema?: string }} */ ctx) {
    const s = requireSession(sessionId)
    if (s.profile.kind === 'mysql' && ctx.database) {
      await s.conn.query(`USE ${quoteIdent('mysql', ctx.database)}`)
      s.activeDatabase = ctx.database
      s.activeSchema = ctx.database
    } else if (s.profile.kind === 'dm' && ctx.schema) {
      await s.conn.query(`SET SCHEMA ${quoteIdent('dm', ctx.schema)}`)
      s.activeSchema = ctx.schema
    } else if (s.profile.kind === 'xugu' && ctx.schema) {
      await s.conn.query(`SET SCHEMA ${quoteIdent('xugu', ctx.schema)}`)
      s.activeSchema = ctx.schema
    } else if (s.profile.kind === 'kingbase' && ctx.schema) {
      await s.conn.query(`SET search_path TO ${quoteIdent('kingbase', ctx.schema)}, public`)
      s.activeSchema = ctx.schema
    }
    return serializeSession(s)
  }

  async function setAutoCommit(/** @type {string} */ sessionId, /** @type {boolean} */ enabled) {
    const s = requireSession(sessionId)
    if (s.profile.kind === 'mysql') {
      await s.conn.query(`SET autocommit = ${enabled ? 1 : 0}`)
    } else if (s.profile.kind === 'kingbase') {
      if (!enabled && !s.inTransaction) {
        await s.conn.query('BEGIN')
        s.inTransaction = true
      } else if (enabled && s.inTransaction) {
        await s.conn.query('COMMIT')
        s.inTransaction = false
      }
    }
    s.autoCommit = enabled
    return serializeSession(s)
  }

  async function commit(/** @type {string} */ sessionId) {
    const s = requireSession(sessionId)
    await s.conn.query('COMMIT')
    s.inTransaction = false
    if (!s.autoCommit && s.profile.kind === 'kingbase') {
      await s.conn.query('BEGIN')
      s.inTransaction = true
    }
    return serializeSession(s)
  }

  async function rollback(/** @type {string} */ sessionId) {
    const s = requireSession(sessionId)
    await s.conn.query('ROLLBACK')
    s.inTransaction = false
    if (!s.autoCommit && s.profile.kind === 'kingbase') {
      await s.conn.query('BEGIN')
      s.inTransaction = true
    }
    return serializeSession(s)
  }

  /**
   * Build SQL preview for staged inline table edits (D07).
   * @param {string} sessionId
   * @param {{
   *   schema?: string, table: string, pkColumns: string[],
   *   inserts: Array<Record<string, any>>,
   *   updates: Array<{ pk: Record<string, any>, changes: Record<string, any> }>,
   *   deletes: Array<Record<string, any>>,
   * }} payload
   */
  function buildDataEditSql(sessionId, payload) {
    const s = requireSession(sessionId)
    const kind = s.profile.kind
    const full = qualifyTable(kind, payload.schema, payload.table)
    /** @type {string[]} */
    const stmts = []

    for (const delPk of payload.deletes || []) {
      const where = payload.pkColumns.map(c => `${quoteIdent(kind, c)} = ${formatLiteral(delPk[c], kind)}`).join(' AND ')
      stmts.push(`DELETE FROM ${full} WHERE ${where}`)
    }
    for (const upd of payload.updates || []) {
      const sets = Object.entries(upd.changes).map(([col, val]) => `${quoteIdent(kind, col)} = ${formatLiteral(val, kind)}`).join(', ')
      if (!sets) continue
      const where = payload.pkColumns.map(c => `${quoteIdent(kind, c)} = ${formatLiteral(upd.pk[c], kind)}`).join(' AND ')
      stmts.push(`UPDATE ${full} SET ${sets} WHERE ${where}`)
    }
    for (const ins of payload.inserts || []) {
      const entries = Object.entries(ins).filter(([, v]) => v !== undefined)
      if (!entries.length) continue
      const cols = entries.map(([c]) => quoteIdent(kind, c)).join(', ')
      const vals = entries.map(([, v]) => formatLiteral(v, kind)).join(', ')
      stmts.push(`INSERT INTO ${full} (${cols}) VALUES (${vals})`)
    }
    return stmts
  }

  return {
    open,
    test,
    close,
    closeAll,
    requireSession,
    useContext,
    setAutoCommit,
    commit,
    rollback,
    buildDataEditSql,
    list: () => [...sessions.values()].map(serializeSession),
  }
}
