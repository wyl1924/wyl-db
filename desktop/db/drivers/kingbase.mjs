// @ts-check
import pg from 'pg'
import { errorMessage, toCell, withTimeout } from '../values.mjs'

/**
 * KingbaseES speaks the PostgreSQL wire protocol (default port 54321), so the community `pg` driver is
 * the primary path. If a Kingbase build uses an auth method `pg` cannot handle, the plan's fallback is
 * the official `kb` driver or the JDBC sidecar.
 *
 * @typedef {import('./index.mjs').DriverConnection} DriverConnection
 * @typedef {import('./index.mjs').ConnectOptions} ConnectOptions
 */

// Return every value as the server's text representation: no Date/time-zone shifts, no float rounding,
// int8/numeric stay exact. bytea arrives as "\x…" text which the grid can show directly.
const rawTypes = { getTypeParser: () => (/** @type {string} */ v) => v }

/** @param {ConnectOptions} o */
function clientConfig(o) {
  return {
    host: o.host,
    port: o.port,
    user: o.username,
    password: o.password,
    database: o.database || 'kingbase',
    connectionTimeoutMillis: o.timeoutMs ?? 10000,
    ssl: o.ssl ? { rejectUnauthorized: false } : undefined,
    application_name: 'WYL DB',
    types: rawTypes,
  }
}

/** @param {ConnectOptions} o @returns {Promise<DriverConnection>} */
export async function connectKingbase(o) {
  const client = new pg.Client(clientConfig(o))
  await client.connect()
  /** @type {Record<number, string>} */
  const typeNames = {}

  async function resolveTypeNames(/** @type {number[]} */ oids) {
    const missing = [...new Set(oids)].filter(id => !(id in typeNames))
    if (!missing.length) return
    try {
      const r = await client.query({ text: `SELECT oid::int, typname FROM pg_type WHERE oid = ANY($1::oid[])`, values: [missing], rowMode: 'array' })
      for (const [oid, name] of r.rows) typeNames[Number(oid)] = String(name)
    } catch {
      for (const id of missing) typeNames[id] = String(id)
    }
  }

  return {
    kind: 'kingbase',
    async query(sql, params = [], opts = {}) {
      const started = performance.now()
      const maxRows = opts.maxRows ?? Infinity
      const res = /** @type {any} */ (await client.query({ text: sql, values: params, rowMode: 'array' }))
      const durationMs = Math.round(performance.now() - started)
      // Simple-query protocol may return several results for a multi-statement string; keep the last.
      const last = Array.isArray(res) ? res[res.length - 1] : res
      const isRowResult = last.fields && last.fields.length > 0
      if (!isRowResult) {
        return { columns: [], rows: [], affected: typeof last.rowCount === 'number' ? last.rowCount : null, truncated: false, durationMs }
      }
      await resolveTypeNames(last.fields.map((/** @type {any} */ f) => f.dataTypeID))
      const truncated = last.rows.length > maxRows
      const kept = truncated ? last.rows.slice(0, maxRows) : last.rows
      return {
        columns: last.fields.map((/** @type {any} */ f) => ({ name: f.name, type: typeNames[f.dataTypeID] })),
        rows: opts.raw ? /** @type {any} */ (kept) : kept.map((/** @type {unknown[]} */ r) => r.map(toCell)),
        affected: null,
        truncated,
        durationMs,
      }
    },
    async cancel() {
      const pid = /** @type {any} */ (client).processID
      if (!pid) return
      const killer = new pg.Client(clientConfig(o))
      await killer.connect()
      try {
        await killer.query('SELECT pg_cancel_backend($1)', [pid]).catch(() => killer.query('SELECT sys_cancel_backend($1)', [pid]))
      } finally {
        await killer.end().catch(() => {})
      }
    },
    async close() {
      await withTimeout(client.end(), 3000, '关闭连接').catch(() => {})
    },
    onError(cb) {
      client.on('error', err => cb(errorMessage(err)))
    },
  }
}
