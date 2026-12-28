// @ts-check
import mysql from 'mysql2/promise'
import { errorMessage, toCell, withTimeout } from '../values.mjs'

/**
 * @typedef {import('./index.mjs').DriverConnection} DriverConnection
 * @typedef {import('./index.mjs').ConnectOptions} ConnectOptions
 */

/** @param {ConnectOptions} o @returns {Promise<DriverConnection>} */
export async function connectMysql(o) {
  const baseCfg = {
    host: o.host,
    port: o.port,
    user: o.username,
    password: o.password,
    database: o.database || undefined,
    charset: 'utf8mb4',
    connectTimeout: o.timeoutMs ?? 10000,
    // Keep values exactly as the server sends them; never let JS round DECIMAL/BIGINT or shift time zones.
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    decimalNumbers: false,
    multipleStatements: false,
    ssl: o.ssl ? { rejectUnauthorized: false } : undefined,
    allowPublicKeyRetrieval: o.allowPublicKeyRetrieval === true,
  }
  let conn
  try {
    conn = await mysql.createConnection(baseCfg)
  } catch (err) {
    if (/** @type {any} */ (err)?.code === 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED') {
      const wrapped = new Error(
        '[PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED] MySQL 8+ 使用 caching_sha2_password 认证，非 TLS 连接默认禁止获取服务端 RSA 公钥。请编辑连接启用「SSL」或勾选「允许获取公钥 (allowPublicKeyRetrieval)」（仅建议本机/可信内网使用）。',
      );
      /** @type {any} */ (wrapped).code = 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED'
      throw wrapped
    }
    throw err
  }
  const threadId = conn.threadId

  return {
    kind: 'mysql',
    async query(sql, params = [], opts = {}) {
      const started = performance.now()
      const maxRows = opts.maxRows ?? Infinity
      const [res, fields] = await conn.query({ sql, values: params, rowsAsArray: true })
      const durationMs = Math.round(performance.now() - started)
      if (!Array.isArray(res)) {
        const header = /** @type {any} */ (res)
        return { columns: [], rows: [], affected: header.affectedRows ?? 0, truncated: false, durationMs }
      }
      const rows = /** @type {unknown[][]} */ (res)
      const truncated = rows.length > maxRows
      const kept = truncated ? rows.slice(0, maxRows) : rows
      return {
        columns: (fields || []).map(f => ({ name: f.name, type: mysqlTypeName(f) })),
        rows: opts.raw ? /** @type {any} */ (kept) : kept.map(r => r.map(toCell)),
        affected: null,
        truncated,
        durationMs,
      }
    },
    async cancel() {
      // KILL QUERY must run on a separate connection.
      const killer = await mysql.createConnection(baseCfg)
      try {
        await killer.query(`KILL QUERY ${Number(threadId)}`)
      } finally {
        await killer.end().catch(() => {})
      }
    },
    async close() {
      await withTimeout(conn.end(), 3000, '关闭连接').catch(() => conn.destroy())
    },
    onError(cb) {
      conn.on('error', err => cb(errorMessage(err)))
    },
  }
}

/** mysql2 field type ids → readable names (subset; unknown ids fall back to the numeric id). */
const MYSQL_TYPES = /** @type {Record<number, string>} */ ({
  0: 'DECIMAL', 1: 'TINYINT', 2: 'SMALLINT', 3: 'INT', 4: 'FLOAT', 5: 'DOUBLE', 6: 'NULL', 7: 'TIMESTAMP',
  8: 'BIGINT', 9: 'MEDIUMINT', 10: 'DATE', 11: 'TIME', 12: 'DATETIME', 13: 'YEAR', 15: 'VARCHAR', 16: 'BIT',
  245: 'JSON', 246: 'DECIMAL', 247: 'ENUM', 248: 'SET', 249: 'TINYBLOB', 250: 'MEDIUMBLOB', 251: 'LONGBLOB',
  252: 'BLOB', 253: 'VARCHAR', 254: 'CHAR', 255: 'GEOMETRY',
})

/** @param {any} f */
function mysqlTypeName(f) {
  const t = MYSQL_TYPES[f.columnType ?? f.type]
  if (!t) return String(f.columnType ?? f.type ?? '')
  // BLOB-family with a non-binary charset (63) is really TEXT.
  if (t.endsWith('BLOB') && f.characterSet !== 63) return t.replace('BLOB', 'TEXT')
  return t
}
