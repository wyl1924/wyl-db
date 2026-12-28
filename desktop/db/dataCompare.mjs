// @ts-check
import { formatLiteral } from './dialects/ddl.mjs'
import { qualifyTable, quoteIdent } from './dialects/index.mjs'

/**
 * Primary-key based table data comparison and sync script generation (D17).
 *
 * @typedef {import('../../src/core/types.ts').DbKind} DbKind
 * @typedef {import('./drivers/index.mjs').DriverConnection} DriverConnection
 */

/**
 * Compare rows of two tables by primary key and produce diff rows + sync SQL targeting `dstKind`.
 * @param {{
 *   srcConn: DriverConnection,
 *   srcKind: DbKind,
 *   srcSchema?: string,
 *   srcTable: string,
 *   dstConn: DriverConnection,
 *   dstKind: DbKind,
 *   dstSchema?: string,
 *   dstTable: string,
 *   pkColumns: string[],
 *   columns: string[],
 *   maxRows?: number,
 * }} opts
 */
export async function compareTableData(opts) {
  const maxRows = Math.max(100, Math.min(50000, opts.maxRows ?? 5000))
  if (!opts.pkColumns.length) throw new Error('数据比较需要至少一个主键列')

  const srcFull = qualifyTable(opts.srcKind, opts.srcSchema, opts.srcTable)
  const dstFull = qualifyTable(opts.dstKind, opts.dstSchema, opts.dstTable)
  const srcCols = opts.columns.map(c => quoteIdent(opts.srcKind, c)).join(', ')
  const dstCols = opts.columns.map(c => quoteIdent(opts.dstKind, c)).join(', ')
  const srcOrd = opts.pkColumns.map(c => quoteIdent(opts.srcKind, c)).join(', ')
  const dstOrd = opts.pkColumns.map(c => quoteIdent(opts.dstKind, c)).join(', ')

  const srcSql =
    opts.srcKind === 'dm'
      ? `SELECT ${srcCols} FROM ${srcFull} ORDER BY ${srcOrd} FETCH FIRST ${maxRows} ROWS ONLY`
      : `SELECT ${srcCols} FROM ${srcFull} ORDER BY ${srcOrd} LIMIT ${maxRows}`
  const dstSql =
    opts.dstKind === 'dm'
      ? `SELECT ${dstCols} FROM ${dstFull} ORDER BY ${dstOrd} FETCH FIRST ${maxRows} ROWS ONLY`
      : `SELECT ${dstCols} FROM ${dstFull} ORDER BY ${dstOrd} LIMIT ${maxRows}`

  const [srcRes, dstRes] = await Promise.all([opts.srcConn.query(srcSql), opts.dstConn.query(dstSql)])
  return diffRowSets(srcRes.rows, dstRes.rows, opts.columns, opts.pkColumns, opts.dstKind, dstFull)
}

/**
 * Pure row-set diff function (exported for unit tests).
 * @param {any[][]} srcRows
 * @param {any[][]} dstRows
 * @param {string[]} columns
 * @param {string[]} pkColumns
 * @param {DbKind} dstKind
 * @param {string} dstFull
 */
export function diffRowSets(srcRows, dstRows, columns, pkColumns, dstKind, dstFull) {
  const pkIndexes = pkColumns.map(p => columns.findIndex(c => c.toLowerCase() === p.toLowerCase())).filter(i => i >= 0)
  if (pkIndexes.length !== pkColumns.length) throw new Error('主键列不在所选列清单中')

  const keyOf = (/** @type {any[]} */ r) => JSON.stringify(pkIndexes.map(i => (r[i] == null ? null : String(r[i]))))
  const srcMap = new Map(srcRows.map(r => [keyOf(r), r]))
  const dstMap = new Map(dstRows.map(r => [keyOf(r), r]))
  const allKeys = [...new Set([...srcMap.keys(), ...dstMap.keys()])]

  /** @type {Array<{ pkKey: string, status: 'insert' | 'update' | 'delete', srcRow: any[] | null, dstRow: any[] | null, changedCols: number[], sql: string }>} */
  const diffs = []
  let equalCount = 0
  const quotedCols = columns.map(c => quoteIdent(dstKind, c))

  for (const k of allKeys) {
    const s = srcMap.get(k)
    const d = dstMap.get(k)
    if (s && !d) {
      const vals = s.map(v => formatLiteral(v, dstKind)).join(', ')
      diffs.push({
        pkKey: k,
        status: 'insert',
        srcRow: s,
        dstRow: null,
        changedCols: columns.map((_, i) => i),
        sql: `INSERT INTO ${dstFull} (${quotedCols.join(', ')}) VALUES (${vals})`,
      })
    } else if (!s && d) {
      const where = pkIndexes.map(i => `${quotedCols[i]} = ${formatLiteral(d[i], dstKind)}`).join(' AND ')
      diffs.push({
        pkKey: k,
        status: 'delete',
        srcRow: null,
        dstRow: d,
        changedCols: [],
        sql: `DELETE FROM ${dstFull} WHERE ${where}`,
      })
    } else if (s && d) {
      const changedCols = []
      for (let i = 0; i < columns.length; i++) {
        const sv = s[i] === undefined ? null : s[i]
        const dv = d[i] === undefined ? null : d[i]
        if (String(sv ?? '\0NULL\0') !== String(dv ?? '\0NULL\0')) changedCols.push(i)
      }
      if (!changedCols.length) {
        equalCount++
      } else {
        const sets = changedCols.map(i => `${quotedCols[i]} = ${formatLiteral(s[i], dstKind)}`).join(', ')
        const where = pkIndexes.map(i => `${quotedCols[i]} = ${formatLiteral(d[i], dstKind)}`).join(' AND ')
        diffs.push({
          pkKey: k,
          status: 'update',
          srcRow: s,
          dstRow: d,
          changedCols,
          sql: `UPDATE ${dstFull} SET ${sets} WHERE ${where}`,
        })
      }
    }
  }

  return {
    columns,
    pkColumns,
    summary: {
      srcCount: srcRows.length,
      dstCount: dstRows.length,
      equal: equalCount,
      insert: diffs.filter(x => x.status === 'insert').length,
      update: diffs.filter(x => x.status === 'update').length,
      delete: diffs.filter(x => x.status === 'delete').length,
    },
    diffs,
  }
}
