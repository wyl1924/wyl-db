// @ts-check
import { formatLiteral } from './dialects/ddl.mjs'
import { qualifyTable, quoteIdent } from './dialects/index.mjs'

/**
 * Primary-key based table data comparison and sync script generation (D17).
 *
 * @typedef {import('../../src/core/types.ts').DbKind} DbKind
 * @typedef {import('./dialects/index.mjs').Dialect} Dialect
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
 *   srcPkColumns?: string[],
 *   srcColumns?: string[],
 *   maxRows?: number,
 * }} opts
 */
export async function compareTableData(opts) {
  const maxRows = Math.max(100, Math.min(50000, opts.maxRows ?? 5000))
  if (!opts.pkColumns.length) throw new Error('数据比较需要至少一个主键列')

  const srcColumnList = opts.srcColumns?.length ? opts.srcColumns : opts.columns
  const srcPkList = opts.srcPkColumns?.length ? opts.srcPkColumns : opts.pkColumns
  if (srcColumnList.length !== opts.columns.length) {
    throw new Error('源表与目标表参与比较的列数不一致')
  }

  const srcFull = qualifyTable(opts.srcKind, opts.srcSchema, opts.srcTable)
  const dstFull = qualifyTable(opts.dstKind, opts.dstSchema, opts.dstTable)
  const srcCols = srcColumnList.map(c => quoteIdent(opts.srcKind, c)).join(', ')
  const dstCols = opts.columns.map(c => quoteIdent(opts.dstKind, c)).join(', ')
  const srcOrd = srcPkList.map(c => quoteIdent(opts.srcKind, c)).join(', ')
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
 * Compare row data across all matching tables (or a chosen subset) between two databases/schemas.
 * Tables missing on target, lacking a primary key, lacking matching PK/columns, or failing to read
 * are marked as `skipped` with a clear reason so the rest of the database comparison still completes.
 *
 * @param {{
 *   srcConn: DriverConnection,
 *   srcDialect: Dialect,
 *   srcCatalog?: string,
 *   srcSchema?: string,
 *   dstConn: DriverConnection,
 *   dstDialect: Dialect,
 *   dstCatalog?: string,
 *   dstSchema?: string,
 *   tableNames?: string[],
 *   dstTableOverride?: string,
 *   ignoreCase?: boolean,
 *   maxRows?: number,
 *   onProgress?: (evt: { index: number, total: number, table: string }) => void,
 * }} opts
 */
export async function compareDatabaseData(opts) {
  const {
    srcConn,
    srcDialect,
    srcCatalog,
    srcSchema,
    dstConn,
    dstDialect,
    dstCatalog,
    dstSchema,
    tableNames,
    dstTableOverride,
    ignoreCase = true,
    maxRows = 5000,
    onProgress,
  } = opts
  const clampedMaxRows = Math.max(100, Math.min(50000, maxRows))
  const norm = (/** @type {string} */ s) => (ignoreCase ? String(s).toLowerCase() : String(s))

  const [srcObjs, dstObjs] = await Promise.all([
    srcDialect.listObjects(srcConn, { catalog: srcCatalog, schema: srcSchema, type: 'table' }),
    dstDialect.listObjects(dstConn, { catalog: dstCatalog, schema: dstSchema, type: 'table' }),
  ])

  const srcByName = new Map(srcObjs.map(o => [norm(o.name), o.name]))
  const dstByName = new Map(dstObjs.map(o => [norm(o.name), o.name]))
  const filteredInput = (tableNames || []).map(n => n.trim()).filter(Boolean)
  const targetNames = filteredInput.length
    ? [...new Set(filteredInput)].map(n => srcByName.get(norm(n)) || n)
    : srcObjs.map(o => o.name)

  const srcQualSchema = srcDialect.kind === 'mysql' ? srcCatalog : srcSchema
  const dstQualSchema = dstDialect.kind === 'mysql' ? dstCatalog : dstSchema
  const hasSingleOverride = targetNames.length === 1 && !!dstTableOverride?.trim()

  /** @type {Array<{
   *   key: string,
   *   srcTable: string,
   *   dstTable: string | null,
   *   status: 'equal' | 'diff' | 'skipped',
   *   skipReason?: string,
   *   truncated: boolean,
   *   columns: string[],
   *   pkColumns: string[],
   *   summary: { srcCount: number, dstCount: number, equal: number, insert: number, update: number, delete: number },
   *   diffs: Array<{ pkKey: string, status: 'insert' | 'update' | 'delete', srcRow: any[] | null, dstRow: any[] | null, changedCols: number[], sql: string }>,
   * }>} */
  const tables = []

  const emptySummary = () => ({ srcCount: 0, dstCount: 0, equal: 0, insert: 0, update: 0, delete: 0 })

  for (let idx = 0; idx < targetNames.length; idx++) {
    const srcName = targetNames[idx]
    onProgress?.({ index: idx + 1, total: targetNames.length, table: srcName })

    const explicitDst = hasSingleOverride ? dstTableOverride.trim() : undefined
    const dstName = explicitDst
      ? dstByName.get(norm(explicitDst)) || explicitDst
      : dstByName.get(norm(srcName)) || null

    if (!dstName || (explicitDst && !dstByName.has(norm(explicitDst)))) {
      tables.push({
        key: `${srcName}->${dstName || ''}`,
        srcTable: srcName,
        dstTable: dstName,
        status: 'skipped',
        skipReason: explicitDst ? `目标库缺少表 ${explicitDst}` : '目标库缺少同名表',
        truncated: false,
        columns: [],
        pkColumns: [],
        summary: emptySummary(),
        diffs: [],
      })
      continue
    }

    try {
      const [srcMeta, dstMeta] = await Promise.all([
        srcDialect.readTable(srcConn, { catalog: srcCatalog, schema: srcSchema, name: srcName }),
        dstDialect.readTable(dstConn, { catalog: dstCatalog, schema: dstSchema, name: dstName }),
      ])

      const srcPk = srcMeta.primaryKey?.columns || []
      if (!srcPk.length) {
        tables.push({
          key: `${srcName}->${dstName}`,
          srcTable: srcName,
          dstTable: dstName,
          status: 'skipped',
          skipReason: '源表无主键',
          truncated: false,
          columns: [],
          pkColumns: [],
          summary: emptySummary(),
          diffs: [],
        })
        continue
      }

      const dstColByNorm = new Map(dstMeta.columns.map(c => [norm(c.name), c.name]))
      /** @type {string[]} */
      const srcColumns = []
      /** @type {string[]} */
      const dstColumns = []
      for (const sc of srcMeta.columns) {
        const dcName = dstColByNorm.get(norm(sc.name))
        if (dcName) {
          srcColumns.push(sc.name)
          dstColumns.push(dcName)
        }
      }

      const missingPk = srcPk.filter(pk => !dstColByNorm.has(norm(pk)))
      if (missingPk.length) {
        tables.push({
          key: `${srcName}->${dstName}`,
          srcTable: srcName,
          dstTable: dstName,
          status: 'skipped',
          skipReason: `目标表缺少主键列: ${missingPk.join(', ')}`,
          truncated: false,
          columns: [],
          pkColumns: [],
          summary: emptySummary(),
          diffs: [],
        })
        continue
      }

      if (!srcColumns.length) {
        tables.push({
          key: `${srcName}->${dstName}`,
          srcTable: srcName,
          dstTable: dstName,
          status: 'skipped',
          skipReason: '两表无共同列',
          truncated: false,
          columns: [],
          pkColumns: [],
          summary: emptySummary(),
          diffs: [],
        })
        continue
      }

      const dstPkColumns = srcPk.map(pk => dstColByNorm.get(norm(pk)) || pk)
      const cmp = await compareTableData({
        srcConn,
        srcKind: srcDialect.kind,
        srcSchema: srcQualSchema,
        srcTable: srcName,
        dstConn,
        dstKind: dstDialect.kind,
        dstSchema: dstQualSchema,
        dstTable: dstName,
        srcPkColumns: srcPk,
        pkColumns: dstPkColumns,
        srcColumns,
        columns: dstColumns,
        maxRows: clampedMaxRows,
      })

      const truncated = cmp.summary.srcCount >= clampedMaxRows || cmp.summary.dstCount >= clampedMaxRows
      tables.push({
        key: `${srcName}->${dstName}`,
        srcTable: srcName,
        dstTable: dstName,
        status: cmp.diffs.length > 0 ? 'diff' : 'equal',
        truncated,
        columns: cmp.columns,
        pkColumns: cmp.pkColumns,
        summary: cmp.summary,
        diffs: cmp.diffs,
      })
    } catch (e) {
      tables.push({
        key: `${srcName}->${dstName}`,
        srcTable: srcName,
        dstTable: dstName,
        status: 'skipped',
        skipReason: e instanceof Error ? e.message : String(e),
        truncated: false,
        columns: [],
        pkColumns: [],
        summary: emptySummary(),
        diffs: [],
      })
    }
  }

  // When comparing the whole database, also surface destination-only tables as skipped so nothing is silently hidden.
  if (!filteredInput.length) {
    for (const dstObj of dstObjs) {
      if (!srcByName.has(norm(dstObj.name))) {
        tables.push({
          key: `->${dstObj.name}`,
          srcTable: dstObj.name,
          dstTable: dstObj.name,
          status: 'skipped',
          skipReason: '仅目标库存在',
          truncated: false,
          columns: [],
          pkColumns: [],
          summary: emptySummary(),
          diffs: [],
        })
      }
    }
  }

  const summary = {
    totalTables: tables.length,
    comparedTables: tables.filter(t => t.status !== 'skipped').length,
    equalTables: tables.filter(t => t.status === 'equal').length,
    diffTables: tables.filter(t => t.status === 'diff').length,
    skippedTables: tables.filter(t => t.status === 'skipped').length,
    truncatedTables: tables.filter(t => t.truncated).length,
    equalRows: tables.reduce((n, t) => n + t.summary.equal, 0),
    insert: tables.reduce((n, t) => n + t.summary.insert, 0),
    update: tables.reduce((n, t) => n + t.summary.update, 0),
    delete: tables.reduce((n, t) => n + t.summary.delete, 0),
    totalDiffSql: tables.reduce((n, t) => n + t.diffs.length, 0),
    maxRows: clampedMaxRows,
  }

  return { summary, tables }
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
