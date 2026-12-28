// @ts-check
import { createWriteStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { generateCreateTableSql, formatLiteral } from './dialects/ddl.mjs'
import { qualifyTable, quoteIdent } from './dialects/index.mjs'
import { splitStatements } from './dialects/split.mjs'
import { topologicalTables } from './diff.mjs'
import { errorMessage } from './values.mjs'

/**
 * Logical SQL backup and restore (D18).
 * Exports DDL + batched INSERT statements to a UTF-8 `.sql` file with progress events,
 * and restores by running the dialect-aware statement splitter with stop-on-error option.
 *
 * @typedef {import('../../src/core/types.ts').DbKind} DbKind
 * @typedef {import('../../src/core/types.ts').TableMeta} TableMeta
 * @typedef {import('./dialects/index.mjs').Dialect} Dialect
 * @typedef {import('./drivers/index.mjs').DriverConnection} DriverConnection
 */

/**
 * @param {{
 *   conn: DriverConnection,
 *   dialect: Dialect,
 *   catalog?: string,
 *   schema?: string,
 *   tableNames: string[],
 *   filePath: string,
 *   includeDrop?: boolean,
 *   includeSchema?: boolean,
 *   includeData?: boolean,
 *   includeViews?: boolean,
 *   batchSize?: number,
 *   onProgress?: (evt: { message: string, table?: string, rows?: number, totalTables: number, doneTables: number }) => void,
 * }} opts
 */
export async function backupToSqlFile(opts) {
  const kind = opts.dialect.kind
  const ns = kind === 'mysql' ? opts.catalog : opts.schema
  const batchSize = Math.max(50, Math.min(2000, opts.batchSize ?? 200))
  const ws = createWriteStream(opts.filePath, 'utf8')
  let totalRows = 0

  const write = async (/** @type {string} */ text) => {
    if (!ws.write(text)) await new Promise(r => ws.once('drain', r))
  }

  try {
    await write(`-- WYL DB 逻辑备份\n-- 数据库类型: ${kind}\n-- 命名空间: ${ns || ''}\n-- 生成时间: ${new Date().toISOString()}\n\n`)
    if (kind === 'mysql') await write('SET FOREIGN_KEY_CHECKS = 0;\n\n')

    /** @type {TableMeta[]} */
    const metas = []
    for (const name of opts.tableNames) {
      metas.push(await opts.dialect.readTable(opts.conn, { catalog: opts.catalog, schema: opts.schema, name }))
    }
    const ordered = topologicalTables(metas)

    let doneTables = 0
    for (const tbl of ordered) {
      const full = qualifyTable(kind, ns, tbl.name)
      opts.onProgress?.({ message: `正在备份 ${tbl.name}…`, table: tbl.name, rows: totalRows, totalTables: ordered.length, doneTables })

      if (opts.includeSchema ?? true) {
        await write(`-- ----------------------------\n-- Table structure for ${tbl.name}\n-- ----------------------------\n`)
        if (opts.includeDrop ?? true) await write(`DROP TABLE IF EXISTS ${full};\n`)
        const ddls = generateCreateTableSql(tbl, kind, { targetSchema: ns })
        for (const s of ddls) await write(`${s};\n`)
        await write('\n')
      }

      if (opts.includeData ?? true) {
        await write(`-- Data for ${tbl.name}\n`)
        const colList = tbl.columns.map(c => quoteIdent(kind, c.name)).join(', ')
        let offset = 0
        while (true) {
          const sql =
            kind === 'dm'
              ? `SELECT ${colList} FROM ${full} OFFSET ${offset} ROWS FETCH NEXT ${batchSize} ROWS ONLY`
              : `SELECT ${colList} FROM ${full} LIMIT ${batchSize} OFFSET ${offset}`
          const res = await opts.conn.query(sql, [], { raw: true })
          if (!res.rows.length) break
          const tuples = res.rows
            .map(
              r =>
                `(${r
                  .map((v, idx) => {
                    const tName = tbl.columns[idx]?.type.name.toLowerCase() || ''
                    if (tName === 'bit' && (Buffer.isBuffer(v) || v instanceof Uint8Array)) {
                      const bitVal = v.length ? v[0] : 0
                      if (kind === 'kingbase' || kind === 'xugu') return bitVal ? 'TRUE' : 'FALSE'
                      if (kind === 'dm') return bitVal ? '1' : '0'
                      return `b'${bitVal.toString(2)}'`
                    }
                    return formatLiteral(v, kind)
                  })
                  .join(', ')})`,
            )
            .join(',\n  ')
          await write(`INSERT INTO ${full} (${colList}) VALUES\n  ${tuples};\n`)
          offset += res.rows.length
          totalRows += res.rows.length
          opts.onProgress?.({ message: `备份数据 ${tbl.name} (${offset} 行)…`, table: tbl.name, rows: totalRows, totalTables: ordered.length, doneTables })
          if (res.rows.length < batchSize) break
        }
        await write('\n')
      }
      doneTables++
    }

    if (opts.includeViews) {
      const views = await opts.dialect.listObjects(opts.conn, { catalog: opts.catalog, schema: opts.schema, type: 'view' }).catch(() => [])
      for (const v of views) {
        const ddl = await opts.dialect.objectDdl(opts.conn, { catalog: opts.catalog, schema: opts.schema, name: v.name, type: 'view' }).catch(() => '')
        if (ddl) {
          await write(`-- View: ${v.name}\n${ddl.replace(/;\s*$/, '')};\n\n`)
        }
      }
    }

    if (kind === 'mysql') await write('SET FOREIGN_KEY_CHECKS = 1;\n')
    opts.onProgress?.({ message: '备份完成', rows: totalRows, totalTables: ordered.length, doneTables: ordered.length })
    return { filePath: opts.filePath, tableCount: ordered.length, rowCount: totalRows }
  } finally {
    await new Promise(resolve => ws.end(() => resolve(undefined)))
  }
}

/**
 * Restore a SQL backup file statement by statement.
 * @param {{
 *   conn: DriverConnection,
 *   kind: DbKind,
 *   filePath: string,
 *   stopOnError?: boolean,
 *   signal?: AbortSignal,
 *   onProgress?: (evt: { done: number, total: number, ok: number, failed: number, message: string }) => void,
 * }} opts
 */
export async function restoreFromSqlFile(opts) {
  const script = await readFile(opts.filePath, 'utf8')
  const stmts = splitStatements(script, opts.kind)
  let ok = 0
  let failed = 0
  /** @type {Array<{ index: number, line: number, sql: string, error: string }>} */
  const errors = []

  for (let i = 0; i < stmts.length; i++) {
    if (opts.signal?.aborted) break
    const st = stmts[i]
    try {
      await opts.conn.query(st.sql)
      ok++
    } catch (err) {
      failed++
      errors.push({ index: i + 1, line: st.startLine, sql: st.sql.slice(0, 180), error: errorMessage(err) })
      if (opts.stopOnError) break
    }
    if (i % 5 === 0 || i === stmts.length - 1) {
      opts.onProgress?.({
        done: i + 1,
        total: stmts.length,
        ok,
        failed,
        message: `正在还原 ${i + 1} / ${stmts.length}（成功 ${ok}，失败 ${failed}）`,
      })
    }
  }
  return { total: stmts.length, ok, failed, errors, aborted: !!opts.signal?.aborted }
}
