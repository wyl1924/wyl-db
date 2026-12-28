// @ts-check
import { createRequire } from 'node:module'
import { errorMessage, toCell, withTimeout } from '../values.mjs'

/**
 * 达梦 DM8 official Node.js driver (`dmdb`).
 * Default port 5236. Uses `createRequire` because `dmdb` is CommonJS and its native/optional deps
 * can vary across Electron/Node builds — loading lazily lets the app report a clear diagnostic
 * instead of crashing at startup (M0 fallback decision point: JDBC sidecar if dmdb fails).
 *
 * @typedef {import('./index.mjs').DriverConnection} DriverConnection
 * @typedef {import('./index.mjs').ConnectOptions} ConnectOptions
 */

const require = createRequire(import.meta.url)

/** @returns {any} */
export function loadDmdb() {
  try {
    return require('dmdb')
  } catch (err) {
    throw new Error(`加载达梦官方驱动 dmdb 失败：${errorMessage(err)}。可在 M0 检查 Node/Electron 兼容性或切换 JDBC 边车。`)
  }
}

/** @param {ConnectOptions} o @returns {Promise<DriverConnection>} */
export async function connectDm(o) {
  const dmdb = loadDmdb()
  const connectString = `${o.host}:${o.port}`
  const cfg = {
    connectString,
    user: o.username,
    password: o.password,
    loginTimeout: Math.max(1, Math.round((o.timeoutMs ?? 10000) / 1000)),
    // Prefer exact string representation for timestamps/numbers when supported by driver version.
    localTimezone: 480,
  }
  const conn = await withTimeout(dmdb.getConnection(cfg), (o.timeoutMs ?? 10000) + 5000, '连接达梦')
  const outFormat = dmdb.OUT_FORMAT_ARRAY ?? 4001
  /** @type {Array<(msg: string) => void>} */
  const errorListeners = []
  let activeStmt = null

  /** @param {any} value */
  async function normaliseDmCell(value) {
    if (value === null || value === undefined) return null
    // dmdb returns LOB objects with getData() for CLOB / BLOB columns.
    if (typeof value === 'object' && typeof value.getData === 'function') {
      try {
        const data = await value.getData()
        return toCell(data)
      } catch (err) {
        return `[LOB 读取失败: ${errorMessage(err)}]`
      }
    }
    return toCell(value)
  }

  return {
    kind: 'dm',
    async query(sql, params = [], opts = {}) {
      const started = performance.now()
      const maxRows = opts.maxRows ?? Infinity
      const execOpts = {
        outFormat,
        autoCommit: opts.autoCommit ?? true,
      }
      // dmdb expects an array for positional `?` binds; pass [] when empty to avoid overload quirks.
      const res = await conn.execute(sql, params.length ? params : [], execOpts)
      activeStmt = null
      const durationMs = Math.round(performance.now() - started)
      const metaData = res?.metaData
      if (!Array.isArray(metaData) || metaData.length === 0) {
        return {
          columns: [],
          rows: [],
          affected: typeof res?.rowsAffected === 'number' ? res.rowsAffected : null,
          truncated: false,
          durationMs,
        }
      }
      const rawRows = Array.isArray(res.rows) ? res.rows : []
      const truncated = rawRows.length > maxRows
      const kept = truncated ? rawRows.slice(0, maxRows) : rawRows
      const rows = []
      for (const r of kept) {
        const out = []
        for (let i = 0; i < r.length; i++) {
          const val = r[i]
          if (opts.raw && val && typeof val === 'object' && typeof val.getData === 'function') {
            out.push(await val.getData())
          } else {
            out.push(opts.raw ? val : await normaliseDmCell(val))
          }
        }
        rows.push(out)
      }
      return {
        columns: metaData.map((/** @type {any} */ m) => ({
          name: String(m.name ?? ''),
          type: m.fetchType != null ? dmTypeLabel(m.fetchType, m.dbTypeName) : m.dbTypeName ? String(m.dbTypeName) : undefined,
        })),
        rows,
        affected: null,
        truncated,
        durationMs,
      }
    },
    async cancel() {
      // dmdb exposes break() on connections in recent versions; fall back cleanly if absent.
      try {
        if (typeof conn.break === 'function') await conn.break()
        else if (activeStmt && typeof activeStmt.close === 'function') await activeStmt.close()
      } catch (err) {
        for (const cb of errorListeners) cb(errorMessage(err))
      }
    },
    async close() {
      await withTimeout(conn.close(), 3000, '关闭达梦连接').catch(() => {})
    },
    onError(cb) {
      errorListeners.push(cb)
    },
  }
}

/** @param {number} fetchType @param {string | undefined} dbTypeName */
function dmTypeLabel(fetchType, dbTypeName) {
  if (dbTypeName) return String(dbTypeName)
  // Common dmdb type constants
  const map = /** @type {Record<number, string>} */ ({
    2001: 'VARCHAR',
    2002: 'NUMBER',
    2003: 'DATE',
    2004: 'BUFFER',
    2006: 'CLOB',
    2007: 'BLOB',
  })
  return map[fetchType] || String(fetchType)
}
