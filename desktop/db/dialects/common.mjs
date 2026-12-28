// @ts-check
/**
 * Helpers shared by the dialect implementations.
 * @typedef {import('../../../src/core/types.ts').ColumnType} ColumnType
 */

/**
 * Parse a full type spelling such as "int(11) unsigned", "decimal(10,2)", "enum('a','b')",
 * "VARCHAR(50 CHAR)", "timestamp(6) with time zone" into the neutral ColumnType.
 * @param {string} raw
 * @returns {ColumnType}
 */
export function parseTypeString(raw) {
  const text = String(raw || '').trim()
  const lower = text.toLowerCase()
  /** @type {ColumnType} */
  const t = { name: lower, raw: text }
  if (/\bunsigned\b/.test(lower)) t.unsigned = true
  const open = text.indexOf('(')
  if (open < 0) {
    t.name = lower.replace(/\s+unsigned\b|\s+zerofill\b/g, '').trim()
    return t
  }
  const close = text.lastIndexOf(')')
  const head = lower.slice(0, open).trim()
  const inner = text.slice(open + 1, close > open ? close : undefined)
  const tail = lower.slice(close + 1).replace(/\bunsigned\b|\bzerofill\b/g, '').trim()
  t.name = tail ? `${head} ${tail}`.replace(/\s+/g, ' ') : head
  if (head === 'enum' || head === 'set') {
    t.values = splitQuotedList(inner)
    return t
  }
  const unitMatch = /\s+(char|byte)\s*$/i.exec(inner)
  if (unitMatch) t.lengthUnit = /** @type {'char'|'byte'} */ (unitMatch[1].toLowerCase())
  const nums = inner.replace(/\s+(char|byte)\s*$/i, '').split(',').map(s => Number(s.trim()))
  if (nums.every(n => Number.isFinite(n))) {
    if (isDecimalLike(head)) {
      t.precision = nums[0]
      if (nums.length > 1) t.scale = nums[1]
    } else if (isTimeLike(head)) {
      t.precision = nums[0]
    } else {
      t.length = nums[0]
    }
  }
  return t
}

/** @param {string} name */
export function isDecimalLike(name) {
  return /^(decimal|numeric|number|dec|float|double|real)$/.test(name)
}

/** @param {string} name */
export function isTimeLike(name) {
  return /^(time|timestamp|datetime|interval)/.test(name)
}

/** "'a','b''c'" → ["a", "b'c"] */
export function splitQuotedList(/** @type {string} */ inner) {
  /** @type {string[]} */
  const out = []
  const re = /'((?:[^']|'')*)'/g
  let m
  while ((m = re.exec(inner))) out.push(m[1].replace(/''/g, "'"))
  return out
}

/** Build a ColumnType from Oracle-style catalog columns (DM ALL_TAB_COLUMNS). */
export function typeFromParts(/** @type {{name: string, length?: number|null, precision?: number|null, scale?: number|null, lengthUnit?: 'byte'|'char'}} */ p) {
  const name = String(p.name || '').toLowerCase()
  /** @type {ColumnType} */
  const t = { name, raw: '' }
  if (isDecimalLike(name)) {
    if (p.precision != null) t.precision = p.precision
    if (p.scale != null && p.precision != null) t.scale = p.scale
  } else if (isTimeLike(name)) {
    if (p.scale != null) t.precision = p.scale
  } else if (p.length != null && hasLength(name)) {
    t.length = p.length
    if (p.lengthUnit) t.lengthUnit = p.lengthUnit
  }
  t.raw = formatType(t)
  return t
}

/** Types whose length is meaningful to show. */
export function hasLength(/** @type {string} */ name) {
  return /^(char|varchar|varchar2|nchar|nvarchar|nvarchar2|character|character varying|binary|varbinary|bit|bit varying|raw)$/.test(name)
}

/** Render a ColumnType back to a type spelling (dialect-neutral, used for display and DDL). */
export function formatType(/** @type {ColumnType} */ t) {
  const base = t.name.toUpperCase()
  if (t.values) return `${base}(${t.values.map(v => `'${v.replace(/'/g, "''")}'`).join(',')})`
  let args = ''
  if (t.precision != null && isDecimalLike(t.name)) args = t.scale != null ? `(${t.precision},${t.scale})` : `(${t.precision})`
  else if (t.precision != null && isTimeLike(t.name)) args = `(${t.precision})`
  else if (t.length != null) args = `(${t.length}${t.lengthUnit === 'char' ? ' CHAR' : ''})`
  return `${base}${args}${t.unsigned ? ' UNSIGNED' : ''}`
}

/** Normalise driver rows (array mode) into objects keyed by column name, lower-cased. */
export function rowsToObjects(/** @type {{columns: {name: string}[], rows: any[][]}} */ r) {
  const names = r.columns.map(c => c.name.toLowerCase())
  return r.rows.map(row => Object.fromEntries(names.map((n, i) => [n, row[i]])))
}

/** @param {unknown} v */
export function num(v) {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/** @param {unknown} v */
export function str(v) {
  return v === null || v === undefined ? '' : String(v)
}
