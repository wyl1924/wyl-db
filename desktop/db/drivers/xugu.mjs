// @ts-check
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { errorMessage, toCell, withTimeout } from '../values.mjs'

/**
 * 虚谷数据库 (XuguDB) driver adapter.
 * Default port 5138, default database `SYSTEM`, default admin `SYSDBA`.
 *
 * NOTE: XuguDB does not publish an official package on public npmjs.org — its official Node.js
 * driver (`XuguDB-NodeJS` / `Xugudbjs`) is distributed through XuguDB's download center / enterprise
 * channels. This adapter dynamically loads a user-supplied module path (`opts.driverPath` or
 * `XUGU_DRIVER_PATH`) or a locally installed `xugudb` / `xugu` package and normalises common
 * `createConnection`/`getConnection` + `query`/`execute` APIs into our `DriverConnection` contract.
 *
 * @typedef {import('./index.mjs').DriverConnection} DriverConnection
 * @typedef {import('./index.mjs').ConnectOptions} ConnectOptions
 */

const require = createRequire(import.meta.url)

const CANDIDATE_NAMES = ['xugudb', 'xugu', 'Xugudbjs', 'xugu-node']

/**
 * Locate and load the XuguDB Node.js driver module if present on disk or in node_modules.
 * @param {string} [customPath]
 * @returns {{ mod: any, source: string } | null}
 */
export function tryLoadXuguDriver(customPath) {
  const candidates = []
  if (customPath && customPath.trim()) candidates.push(customPath.trim())
  if (process.env.XUGU_DRIVER_PATH && process.env.XUGU_DRIVER_PATH.trim()) candidates.push(process.env.XUGU_DRIVER_PATH.trim())
  candidates.push(...CANDIDATE_NAMES)

  for (const target of candidates) {
    // Skip non-existent explicit filesystem paths early.
    if ((target.startsWith('/') || target.startsWith('.') || /^[A-Za-z]:\\/.test(target)) && !existsSync(target)) {
      continue
    }
    try {
      const mod = require(target)
      if (mod) return { mod, source: target }
    } catch {
      // try next candidate
    }
  }
  return null
}

/** @param {ConnectOptions & { driverPath?: string }} o @returns {Promise<DriverConnection>} */
export async function connectXugu(o) {
  const loaded = tryLoadXuguDriver(o.driverPath)
  if (!loaded) {
    const jdbcUrl = `jdbc:xugu://${o.host}:${o.port}/${o.database || 'SYSTEM'}`
    throw new Error(
      `未检测到虚谷官方 Node.js 驱动（npm 公共仓库无官方包）。请在连接配置中填写官方 XuguDB-NodeJS / Xugudbjs 驱动路径，或设置环境变量 XUGU_DRIVER_PATH；JDBC 兜底连接串参考：${jdbcUrl}`,
    )
  }

  const drv = loaded.mod
  const cfg = {
    host: o.host,
    port: Number(o.port) || 5138,
    database: o.database || 'SYSTEM',
    user: o.username,
    password: o.password,
    connectTimeout: o.timeoutMs ?? 10000,
    charset: 'UTF8',
  }

  let conn
  if (typeof drv.createConnection === 'function') {
    conn = await withTimeout(Promise.resolve(drv.createConnection(cfg)), (o.timeoutMs ?? 10000) + 5000, '连接虚谷数据库')
  } else if (typeof drv.getConnection === 'function') {
    conn = await withTimeout(
      Promise.resolve(drv.getConnection({ ...cfg, connectString: `${cfg.host}:${cfg.port}/${cfg.database}` })),
      (o.timeoutMs ?? 10000) + 5000,
      '连接虚谷数据库',
    )
  } else if (typeof drv.Client === 'function') {
    conn = new drv.Client(cfg)
    if (typeof conn.connect === 'function') {
      await withTimeout(Promise.resolve(conn.connect()), (o.timeoutMs ?? 10000) + 5000, '连接虚谷数据库')
    }
  } else {
    throw new Error(`已加载虚谷驱动（${loaded.source}），但未识别到 createConnection / getConnection / Client 入口`)
  }

  /** @type {Array<(msg: string) => void>} */
  const errorListeners = []
  if (typeof conn.on === 'function') {
    conn.on('error', (/** @type {unknown} */ err) => {
      const msg = errorMessage(err)
      for (const cb of errorListeners) cb(msg)
    })
  }

  return {
    kind: 'xugu',
    async query(sql, params = [], opts = {}) {
      const started = performance.now()
      const maxRows = opts.maxRows ?? Infinity
      const rawRes =
        typeof conn.query === 'function'
          ? await conn.query(sql, params)
          : typeof conn.execute === 'function'
            ? await conn.execute(sql, params)
            : typeof conn.executeSql === 'function'
              ? await conn.executeSql(sql, params)
              : (() => {
                  throw new Error('虚谷驱动连接实例不支持 query / execute 方法')
                })()

      const durationMs = Math.round(performance.now() - started)
      return normaliseXuguResult(rawRes, maxRows, !!opts.raw, durationMs)
    },
    async cancel() {
      if (typeof conn.cancel === 'function') await conn.cancel().catch(() => {})
      else if (typeof conn.break === 'function') await conn.break().catch(() => {})
    },
    async close() {
      const closer = conn.end || conn.close
      if (typeof closer === 'function') {
        await withTimeout(Promise.resolve(closer.call(conn)), 3000, '关闭虚谷连接').catch(() => {})
      }
    },
    onError(cb) {
      errorListeners.push(cb)
    },
  }
}

/**
 * Normalise heterogeneous driver return shapes (`[rows, fields]`, `{ rows, metaData }`, `{ columns, rows }`,
 * `{ affectedRows }`, or plain row-object array) into our `QueryResult`.
 * @param {any} rawRes
 * @param {number} maxRows
 * @param {boolean} raw
 * @param {number} durationMs
 */
export function normaliseXuguResult(rawRes, maxRows, raw, durationMs) {
  let rows = null
  let fields = null
  let affected = null

  if (Array.isArray(rawRes) && rawRes.length === 2 && Array.isArray(rawRes[0]) && (rawRes[1] === undefined || Array.isArray(rawRes[1]))) {
    // mysql2-style [rows, fields]
    ;[rows, fields] = rawRes
  } else if (rawRes && typeof rawRes === 'object' && !Array.isArray(rawRes)) {
    if (Array.isArray(rawRes.rows)) rows = rawRes.rows
    fields = rawRes.metaData || rawRes.fields || rawRes.columns || null
    if (typeof rawRes.affectedRows === 'number') affected = rawRes.affectedRows
    else if (typeof rawRes.rowsAffected === 'number') affected = rawRes.rowsAffected
    else if (typeof rawRes.rowCount === 'number' && !rows) affected = rawRes.rowCount
  } else if (Array.isArray(rawRes)) {
    rows = rawRes
  }

  if (!rows) {
    return { columns: [], rows: [], affected: affected ?? 0, truncated: false, durationMs }
  }

  /** @type {Array<{ name: string, type?: string }>} */
  let columns = []
  if (Array.isArray(fields) && fields.length) {
    columns = fields.map((/** @type {any} */ f) => ({
      name: String(f.name ?? f.columnName ?? f.label ?? f),
      type: f.typeName || f.dbTypeName || f.type ? String(f.typeName || f.dbTypeName || f.type) : undefined,
    }))
  } else if (rows.length && rows[0] && typeof rows[0] === 'object' && !Array.isArray(rows[0])) {
    columns = Object.keys(rows[0]).map(name => ({ name }))
  }

  if (!columns.length && !rows.length) {
    return { columns: [], rows: [], affected: affected ?? 0, truncated: false, durationMs }
  }

  const truncated = rows.length > maxRows
  const kept = truncated ? rows.slice(0, maxRows) : rows
  const matrix = kept.map((/** @type {any} */ r) => {
    const arr = Array.isArray(r) ? r : columns.map(c => r?.[c.name])
    return raw ? arr : arr.map(toCell)
  })
  return { columns, rows: matrix, affected: null, truncated, durationMs }
}
