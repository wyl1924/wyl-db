// @ts-check
/**
 * Value normalisation shared by all drivers.
 * Results cross the IPC boundary, so every cell must be JSON-safe and display-ready.
 */

const MAX_BINARY_PREVIEW = 64

/** @param {unknown} v @returns {string | number | boolean | null} */
export function toCell(v) {
  if (v === null || v === undefined) return null
  switch (typeof v) {
    case 'string':
    case 'boolean':
      return v
    case 'number':
      return Number.isFinite(v) ? v : String(v)
    case 'bigint':
      return v.toString()
    default:
      break
  }
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
    const buf = Buffer.from(/** @type {Uint8Array} */ (v))
    const hex = buf.subarray(0, MAX_BINARY_PREVIEW).toString('hex').toUpperCase()
    return `0x${hex}${buf.length > MAX_BINARY_PREVIEW ? `…（${buf.length} 字节）` : ''}`
  }
  if (v instanceof Date) return formatDate(v)
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

/** @param {Date} d */
export function formatDate(d) {
  if (Number.isNaN(d.getTime())) return String(d)
  const p = (/** @type {number} */ n, w = 2) => String(n).padStart(w, '0')
  const base = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  const ms = d.getMilliseconds()
  return ms ? `${base}.${p(ms, 3)}` : base
}

/** @param {unknown} err */
export function errorMessage(err) {
  if (!err) return '未知错误'
  if (typeof err === 'string') return err
  const e = /** @type {any} */ (err)
  // AggregateError from net (IPv4/IPv6 both refused) has an empty message.
  if (!e.message && Array.isArray(e.errors) && e.errors.length) return errorMessage(e.errors[0])
  const code = e.code && !String(e.message || '').includes(e.code) ? `[${e.code}] ` : ''
  return `${code}${e.message || String(err)}`
}

/** @template T @param {Promise<T>} p @param {number} ms @param {string} what @returns {Promise<T>} */
export function withTimeout(p, ms, what) {
  /** @type {NodeJS.Timeout} */
  let t
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise((_, reject) => {
      t = setTimeout(() => reject(new Error(`${what}超时（${Math.round(ms / 1000)} 秒）`)), ms)
    }),
  ])
}
