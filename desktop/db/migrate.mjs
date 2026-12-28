// @ts-check
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { generateCreateTableSql, formatForeignKeyClause, formatLiteral } from './dialects/ddl.mjs'
import { qualifyTable, quoteIdent } from './dialects/index.mjs'
import { mapColumnType } from './dialects/typeMap.mjs'
import { topologicalTables } from './diff.mjs'
import { errorMessage } from './values.mjs'

/**
 * Cross-database migration engine (D15) and validation/reporting (D16).
 *
 * Features:
 *  - Builds default editable column type mapping plan with conversion warnings
 *  - Creates target tables first (FKs deferred until data finishes so load order never blocks)
 *  - Streams data in primary-key batches when PK is present (OFFSET/LIMIT otherwise)
 *  - Persists PK checkpoints to disk so interrupted migrations can resume without duplicating rows
 *  - Handles MySQL zero dates (0000-00-00 → NULL with warning) and tracks empty-string → NULL risk
 *  - Resets target AUTO_INCREMENT / IDENTITY / SEQUENCE values after load
 *  - Captures failed rows with error detail
 *  - Validates row counts + optional checksum (sorted PK chunks) and exports HTML / Markdown reports
 *
 * @typedef {import('../../src/core/types.ts').DbKind} DbKind
 * @typedef {import('../../src/core/types.ts').TableMeta} TableMeta
 * @typedef {import('../../src/core/types.ts').ServerInfo} ServerInfo
 * @typedef {import('./dialects/index.mjs').Dialect} Dialect
 * @typedef {import('./drivers/index.mjs').DriverConnection} DriverConnection
 */

/**
 * Produce the editable migration plan for a selected list of source tables.
 * @param {{
 *   srcConn: DriverConnection,
 *   srcDialect: Dialect,
 *   srcInfo?: Partial<ServerInfo> | null,
 *   srcCatalog?: string,
 *   srcSchema?: string,
 *   dstDialect: Dialect,
 *   dstInfo?: Partial<ServerInfo> | null,
 *   dstSchema?: string,
 *   tableNames: string[],
 * }} opts
 */
export async function buildMigrationPlan(opts) {
  /** @type {TableMeta[]} */
  const tables = []
  for (const name of opts.tableNames) {
    tables.push(await opts.srcDialect.readTable(opts.srcConn, { catalog: opts.srcCatalog, schema: opts.srcSchema, name }))
  }
  const ordered = topologicalTables(tables)
  return ordered.map(t => {
    const columnMappings = t.columns.map(col => {
      const mapped = mapColumnType(col.type, opts.srcDialect.kind, opts.dstDialect.kind, { srcInfo: opts.srcInfo, dstInfo: opts.dstInfo })
      return {
        column: col.name,
        srcType: col.type.raw,
        dstType: mapped.sql,
        warnings: mapped.warnings,
        nullable: col.nullable,
        autoIncrement: col.autoIncrement,
      }
    })
    return {
      name: t.name,
      table: t,
      hasPk: !!(t.primaryKey && t.primaryKey.columns.length > 0),
      pkColumns: t.primaryKey?.columns || [],
      columnMappings,
      previewDdl: generateCreateTableSql(t, opts.dstDialect.kind, {
        targetSchema: opts.dstSchema,
        includeForeignKeys: false,
        srcInfo: opts.srcInfo,
        dstInfo: opts.dstInfo,
      }).join(';\n') + ';',
      fkStatements: (t.foreignKeys || []).map(fk =>
        `ALTER TABLE ${qualifyTable(opts.dstDialect.kind, opts.dstSchema, t.name)} ADD ${formatForeignKeyClause(fk, opts.dstDialect.kind, opts.dstSchema)}`,
      ),
    }
  })
}

/**
 * Execute a migration job with batching, checkpoint resume, validation, and report generation.
 *
 * @param {{
 *   jobId: string,
 *   checkpointDir: string,
 *   resume?: boolean,
 *   srcConn: DriverConnection,
 *   srcDialect: Dialect,
 *   srcInfo?: Partial<ServerInfo> | null,
 *   srcCatalog?: string,
 *   srcSchema?: string,
 *   dstConn: DriverConnection,
 *   dstDialect: Dialect,
 *   dstInfo?: Partial<ServerInfo> | null,
 *   dstCatalog?: string,
 *   dstSchema?: string,
 *   tables: Array<{
 *     name: string,
 *     table: TableMeta,
 *     typeOverrides?: Record<string, string>,
 *     createDdl?: boolean,
 *     copyData?: boolean,
 *   }>,
 *   batchSize?: number,
 *   dropExisting?: boolean,
 *   addForeignKeys?: boolean,
 *   validateChecksum?: boolean,
 *   checksumSampleRows?: number,
 *   signal?: AbortSignal,
 *   onProgress?: (evt: any) => void,
 * }} opts
 */
export async function runMigration(opts) {
  const startedAt = new Date().toISOString()
  const batchSize = Math.max(50, Math.min(5000, opts.batchSize ?? 500))
  const cpPath = path.join(opts.checkpointDir, `${opts.jobId}.json`)
  await mkdir(opts.checkpointDir, { recursive: true })

  /** @type {Record<string, { lastPk?: any[], offset?: number, migratedRows: number, completed: boolean }>} */
  let checkpoints = {}
  if (opts.resume) {
    try {
      checkpoints = JSON.parse(await readFile(cpPath, 'utf8'))
    } catch {
      checkpoints = {}
    }
  }
  const saveCheckpoint = async () => {
    await writeFile(cpPath, JSON.stringify(checkpoints, null, 2), 'utf8').catch(() => {})
  }

  const srcKind = opts.srcDialect.kind
  const dstKind = opts.dstDialect.kind
  const srcNs = srcKind === 'mysql' ? opts.srcCatalog : opts.srcSchema
  const dstNs = dstKind === 'mysql' ? opts.dstCatalog : opts.dstSchema
  const oracleEmptyRisk = (dstKind === 'kingbase' && opts.dstInfo?.compatMode === 'oracle') || dstKind === 'dm'

  /** @type {Array<{
   *   table: string, status: 'ok' | 'partial' | 'failed' | 'skipped',
   *   srcRows: number, dstRows: number, migratedRows: number, failedRows: number,
   *   zeroDatesNullified: number, emptyStringsFound: number,
   *   checksumMatch: boolean | null, durationMs: number,
   *   errors: string[], warnings: string[],
   * }>} */
  const tableReports = []
  /** @type {Array<{ table: string, rowPreview: string, error: string }>} */
  const failedRowSamples = []

  // Phase 1: Create DDL (tables without FKs)
  for (const item of opts.tables) {
    if (opts.signal?.aborted) break
    if (item.createDdl === false || checkpoints[item.name]?.migratedRows > 0) continue
    const tblFull = qualifyTable(dstKind, dstNs, item.name)
    if (opts.dropExisting) {
      await opts.dstConn.query(`DROP TABLE IF EXISTS ${tblFull}`).catch(() => {})
    }
    const ddlStmts = generateCreateTableSql(item.table, dstKind, {
      targetSchema: dstNs,
      includeForeignKeys: false,
      columnTypeOverrides: item.typeOverrides,
      srcInfo: opts.srcInfo,
      dstInfo: opts.dstInfo,
    })
    for (const sql of ddlStmts) {
      opts.onProgress?.({ phase: 'ddl', table: item.name, message: `建表/索引：${item.name}` })
      await opts.dstConn.query(sql)
    }
  }

  // Phase 2: Stream data table by table
  for (const item of opts.tables) {
    if (opts.signal?.aborted) break
    const t0 = performance.now()
    const cp = checkpoints[item.name] || { migratedRows: 0, completed: false }
    checkpoints[item.name] = cp
    const rep = {
      table: item.name,
      status: /** @type {'ok' | 'partial' | 'failed' | 'skipped'} */ ('ok'),
      srcRows: 0,
      dstRows: 0,
      migratedRows: cp.migratedRows,
      failedRows: 0,
      zeroDatesNullified: 0,
      emptyStringsFound: 0,
      checksumMatch: /** @type {boolean | null} */ (null),
      durationMs: 0,
      errors: /** @type {string[]} */ ([]),
      warnings: /** @type {string[]} */ ([]),
    }

    const srcFull = qualifyTable(srcKind, srcNs, item.name)
    const dstFull = qualifyTable(dstKind, dstNs, item.name)
    const cols = item.table.columns.map(c => c.name)
    const pkCols = item.table.primaryKey?.columns || []
    const srcColList = cols.map(c => quoteIdent(srcKind, c)).join(', ')
    const dstColList = cols.map(c => quoteIdent(dstKind, c)).join(', ')

    try {
      const cntRes = await opts.srcConn.query(`SELECT COUNT(*) FROM ${srcFull}`)
      rep.srcRows = Number(cntRes.rows[0]?.[0] ?? 0)
    } catch (err) {
      rep.errors.push(`统计源表行数失败：${errorMessage(err)}`)
    }

    if (item.copyData === false || cp.completed) {
      rep.status = cp.completed ? 'ok' : 'skipped'
    } else {
      const canKeyset = pkCols.length === 1 // Single-column PK keyset resume for maximum speed & safety
      let offset = cp.offset ?? 0
      /** @type {any} */
      let lastPk = cp.lastPk?.[0]

      while (!opts.signal?.aborted) {
        let selectSql
        if (canKeyset) {
          const pkQ = quoteIdent(srcKind, pkCols[0])
          const where = lastPk !== undefined ? ` WHERE ${pkQ} > ${formatLiteral(lastPk, srcKind)}` : ''
          selectSql =
            srcKind === 'dm'
              ? `SELECT ${srcColList} FROM ${srcFull}${where} ORDER BY ${pkQ} FETCH FIRST ${batchSize} ROWS ONLY`
              : `SELECT ${srcColList} FROM ${srcFull}${where} ORDER BY ${pkQ} LIMIT ${batchSize}`
        } else {
          const orderBy = pkCols.length ? ` ORDER BY ${pkCols.map(c => quoteIdent(srcKind, c)).join(', ')}` : ''
          selectSql =
            srcKind === 'dm'
              ? `SELECT ${srcColList} FROM ${srcFull}${orderBy} OFFSET ${offset} ROWS FETCH NEXT ${batchSize} ROWS ONLY`
              : `SELECT ${srcColList} FROM ${srcFull}${orderBy} LIMIT ${batchSize} OFFSET ${offset}`
        }

        let batch
        try {
          batch = await opts.srcConn.query(selectSql, [], { raw: true })
        } catch (err) {
          rep.status = 'failed'
          rep.errors.push(`读取源批次失败：${errorMessage(err)}`)
          break
        }
        if (!batch.rows.length) {
          cp.completed = true
          await saveCheckpoint()
          break
        }

        const sanitizedRows = batch.rows.map(r =>
          r.map((val, idx) => {
            if (typeof val === 'string') {
              const colType = item.table.columns[idx]?.type.name.toLowerCase() || ''
              if ((colType === 'date' || colType === 'datetime' || colType === 'timestamp') && /^0000-00-00/.test(val)) {
                rep.zeroDatesNullified++
                return null
              }
              if (oracleEmptyRisk && val === '') rep.emptyStringsFound++
            }
            return val
          }),
        )

        // Attempt multi-row batch insert; on failure fall back to row-by-row so good rows succeed & bad rows are recorded.
        try {
          const insertSql = buildBatchInsert(dstKind, dstFull, dstColList, sanitizedRows, item.table.columns)
          await opts.dstConn.query(insertSql)
          rep.migratedRows += sanitizedRows.length
        } catch {
          for (const row of sanitizedRows) {
            try {
              const singleSql = buildBatchInsert(dstKind, dstFull, dstColList, [row], item.table.columns)
              await opts.dstConn.query(singleSql)
              rep.migratedRows++
            } catch (rowErr) {
              rep.failedRows++
              if (failedRowSamples.length < 200) {
                failedRowSamples.push({
                  table: item.name,
                  rowPreview: JSON.stringify(row.map(v => (Buffer.isBuffer(v) ? `0x${v.toString('hex').toUpperCase()}` : v))).slice(0, 200),
                  error: errorMessage(rowErr),
                })
              }
            }
          }
        }

        if (canKeyset) {
          const pkIdx = cols.indexOf(pkCols[0])
          lastPk = batch.rows[batch.rows.length - 1][pkIdx]
          cp.lastPk = [lastPk]
        } else {
          offset += batch.rows.length
          cp.offset = offset
        }
        cp.migratedRows = rep.migratedRows
        await saveCheckpoint()

        opts.onProgress?.({
          phase: 'data',
          table: item.name,
          migratedRows: rep.migratedRows,
          totalRows: rep.srcRows,
          failedRows: rep.failedRows,
          message: `${item.name}: ${rep.migratedRows} / ${rep.srcRows}`,
        })

        if (batch.rows.length < batchSize) {
          cp.completed = true
          await saveCheckpoint()
          break
        }
      }

      if (rep.failedRows > 0 && rep.migratedRows > 0) rep.status = 'partial'
      else if (rep.failedRows > 0 && rep.migratedRows === 0) rep.status = 'failed'
      if (rep.zeroDatesNullified > 0) rep.warnings.push(`${rep.zeroDatesNullified} 个零日期（0000-00-00）已转为 NULL`)
      if (rep.emptyStringsFound > 0) rep.warnings.push(`检测到 ${rep.emptyStringsFound} 个空字符串，目标库（Oracle 兼容模式/达梦）可能将其视作 NULL`)

      // Reset identity / auto_increment sequence after loading data
      await resetIdentity(opts.dstConn, dstKind, dstNs, item.table).catch(err => {
        rep.warnings.push(`重置自增起点失败：${errorMessage(err)}`)
      })
    }

    // Phase 3: Validate row counts & optional checksum
    try {
      const dstCnt = await opts.dstConn.query(`SELECT COUNT(*) FROM ${dstFull}`)
      rep.dstRows = Number(dstCnt.rows[0]?.[0] ?? 0)
      if (rep.srcRows !== rep.dstRows && rep.status === 'ok') {
        rep.status = 'partial'
        rep.warnings.push(`行数不一致：源 ${rep.srcRows}，目标 ${rep.dstRows}`)
      }
    } catch (err) {
      rep.warnings.push(`统计目标行数失败：${errorMessage(err)}`)
    }

    if (opts.validateChecksum && pkCols.length && rep.status !== 'failed') {
      try {
        const limit = opts.checksumSampleRows ?? 2000
        const [srcHash, dstHash] = await Promise.all([
          computeTableChecksum(opts.srcConn, srcKind, srcFull, cols, pkCols, limit),
          computeTableChecksum(opts.dstConn, dstKind, dstFull, cols, pkCols, limit),
        ])
        rep.checksumMatch = srcHash === dstHash
        if (!rep.checksumMatch) rep.warnings.push(`抽样校验和（前 ${limit} 行）不一致，可能存在空串/NULL、浮点精度或时区差异`)
      } catch (err) {
        rep.warnings.push(`校验和计算失败：${errorMessage(err)}`)
      }
    }

    rep.durationMs = Math.round(performance.now() - t0)
    tableReports.push(rep)
  }

  // Phase 4: Deferred foreign keys
  /** @type {string[]} */
  const fkErrors = []
  if ((opts.addForeignKeys ?? true) && !opts.signal?.aborted) {
    for (const item of opts.tables) {
      for (const fk of item.table.foreignKeys || []) {
        const sql = `ALTER TABLE ${qualifyTable(dstKind, dstNs, item.name)} ADD ${formatForeignKeyClause(fk, dstKind, dstNs)}`
        try {
          opts.onProgress?.({ phase: 'fk', table: item.name, message: `添加外键：${fk.name}` })
          await opts.dstConn.query(sql)
        } catch (err) {
          fkErrors.push(`${item.name}.${fk.name}: ${errorMessage(err)}`)
        }
      }
    }
  }

  const finishedAt = new Date().toISOString()
  const report = {
    jobId: opts.jobId,
    startedAt,
    finishedAt,
    aborted: !!opts.signal?.aborted,
    srcKind,
    dstKind,
    srcNamespace: srcNs || '',
    dstNamespace: dstNs || '',
    tables: tableReports,
    failedRowSamples,
    fkErrors,
    totalMigratedRows: tableReports.reduce((s, r) => s + r.migratedRows, 0),
    totalFailedRows: tableReports.reduce((s, r) => s + r.failedRows, 0),
  }
  return {
    report,
    markdown: formatMigrationMarkdown(report),
    html: formatMigrationHtml(report),
  }
}

/**
 * @param {DbKind} kind @param {string} tableFull @param {string} colList @param {any[][]} rows
 * @param {import('../../src/core/types.ts').ColumnMeta[]} [columns]
 */
function buildBatchInsert(kind, tableFull, colList, rows, columns = []) {
  const fmt = (/** @type {any} */ v, /** @type {number} */ idx) => {
    const tName = columns[idx]?.type.name.toLowerCase() || ''
    if (tName === 'bit' && (Buffer.isBuffer(v) || v instanceof Uint8Array)) {
      const bitVal = v.length ? v[0] : 0
      if (kind === 'kingbase' || kind === 'xugu') return bitVal ? 'TRUE' : 'FALSE'
      if (kind === 'dm') return bitVal ? '1' : '0'
      return `b'${bitVal.toString(2)}'`
    }
    return formatLiteral(v, kind)
  }
  const tuples = rows.map(r => `(${r.map(fmt).join(', ')})`).join(', ')
  return `INSERT INTO ${tableFull} (${colList}) VALUES ${tuples}`
}

/**
 * @param {DriverConnection} conn @param {DbKind} kind @param {string | undefined} schema @param {TableMeta} table
 */
async function resetIdentity(conn, kind, schema, table) {
  const aiCol = table.columns.find(c => c.autoIncrement)
  if (!aiCol) return
  const tblFull = qualifyTable(kind, schema, table.name)
  const colQ = quoteIdent(kind, aiCol.name)
  const r = await conn.query(`SELECT MAX(${colQ}) FROM ${tblFull}`)
  const maxVal = Number(r.rows[0]?.[0] ?? 0)
  if (!Number.isFinite(maxVal) || maxVal <= 0) return
  const next = maxVal + 1
  if (kind === 'mysql') {
    await conn.query(`ALTER TABLE ${tblFull} AUTO_INCREMENT = ${next}`)
  } else if (kind === 'kingbase') {
    await conn.query(`SELECT setval(pg_get_serial_sequence(${formatLiteral(tblFull, 'kingbase')}, ${formatLiteral(aiCol.name, 'kingbase')}), ${maxVal}, true)`)
  } else if (kind === 'dm' || kind === 'xugu') {
    // DM / XuguDB identity columns are updated via ALTER TABLE ... MODIFY ... IDENTITY(next, step).
    await conn.query(`ALTER TABLE ${tblFull} MODIFY ${colQ} IDENTITY(${next}, ${aiCol.identity?.step ?? 1})`)
  }
}

/**
 * @param {DriverConnection} conn @param {DbKind} kind @param {string} tblFull
 * @param {string[]} cols @param {string[]} pkCols @param {number} limit
 */
async function computeTableChecksum(conn, kind, tblFull, cols, pkCols, limit) {
  const sel = cols.map(c => quoteIdent(kind, c)).join(', ')
  const ord = pkCols.map(c => quoteIdent(kind, c)).join(', ')
  const sql =
    kind === 'dm'
      ? `SELECT ${sel} FROM ${tblFull} ORDER BY ${ord} FETCH FIRST ${limit} ROWS ONLY`
      : `SELECT ${sel} FROM ${tblFull} ORDER BY ${ord} LIMIT ${limit}`
  const r = await conn.query(sql)
  const h = createHash('sha256')
  for (const row of r.rows) {
    // Normalise null/empty-string display consistently for cross-engine comparison
    h.update(row.map(v => (v === null || v === undefined ? '\\N' : String(v).trim())).join('\x1f') + '\x1e')
  }
  return h.digest('hex')
}

/** @param {any} report */
export function formatMigrationMarkdown(report) {
  const lines = [
    `# 数据迁移报告 (${report.jobId})`,
    '',
    `- 方向：\`${report.srcKind}:${report.srcNamespace}\` → \`${report.dstKind}:${report.dstNamespace}\``,
    `- 开始时间：${report.startedAt}`,
    `- 结束时间：${report.finishedAt}`,
    `- 总迁移行数：${report.totalMigratedRows}，失败行数：${report.totalFailedRows}${report.aborted ? '（已中止）' : ''}`,
    '',
    '| 表名 | 状态 | 源行数 | 目标行数 | 已迁移 | 失败 | 校验和 | 耗时 (ms) | 告警 / 错误 |',
    '| --- | --- | ---: | ---: | ---: | ---: | --- | ---: | --- |',
  ]
  for (const t of report.tables) {
    const ck = t.checksumMatch === null ? '未执行' : t.checksumMatch ? '一致' : '不一致'
    const note = [...t.errors, ...t.warnings].join('；') || '—'
    lines.push(`| ${t.table} | ${t.status} | ${t.srcRows} | ${t.dstRows} | ${t.migratedRows} | ${t.failedRows} | ${ck} | ${t.durationMs} | ${note} |`)
  }
  if (report.fkErrors?.length) {
    lines.push('', '## 外键恢复错误', ...report.fkErrors.map((/** @type {string} */ e) => `- ${e}`))
  }
  if (report.failedRowSamples?.length) {
    lines.push('', `## 失败行示例（共 ${report.failedRowSamples.length} 条）`, ...report.failedRowSamples.slice(0, 20).map((/** @type {any} */ f) => `- \`${f.table}\`: ${f.error} — ${f.rowPreview}`))
  }
  return lines.join('\n')
}

/** @param {any} report */
export function formatMigrationHtml(report) {
  const esc = (/** @type {unknown} */ s) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] || c))
  const rows = report.tables
    .map(
      (/** @type {any} */ t) => `<tr><td>${esc(t.table)}</td><td>${esc(t.status)}</td><td>${t.srcRows}</td><td>${t.dstRows}</td><td>${t.migratedRows}</td><td>${t.failedRows}</td><td>${t.checksumMatch === null ? '未执行' : t.checksumMatch ? '一致' : '不一致'}</td><td>${t.durationMs}</td><td>${esc([...t.errors, ...t.warnings].join('；') || '—')}</td></tr>`,
    )
    .join('\n')
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>数据迁移报告 ${esc(report.jobId)}</title><style>body{font-family:-apple-system,"PingFang SC",sans-serif;background:#0e131b;color:#ebf0f7;padding:24px}table{border-collapse:collapse;width:100%;margin-top:16px}th,td{border:1px solid #293443;padding:8px 10px;text-align:left;font-size:13px}th{background:#151d28;color:#96a6bb}</style></head><body><h1>数据迁移报告 (${esc(report.jobId)})</h1><p>${esc(report.srcKind)}:${esc(report.srcNamespace)} → ${esc(report.dstKind)}:${esc(report.dstNamespace)} · 总迁移 ${report.totalMigratedRows} 行 · 失败 ${report.totalFailedRows} 行</p><table><thead><tr><th>表名</th><th>状态</th><th>源行数</th><th>目标行数</th><th>已迁移</th><th>失败</th><th>校验和</th><th>耗时(ms)</th><th>告警/错误</th></tr></thead><tbody>${rows}</tbody></table></body></html>`
}
