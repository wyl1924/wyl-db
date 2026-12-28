// @ts-check
import { createReadStream, createWriteStream } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { formatLiteral } from './dialects/ddl.mjs'
import { qualifyTable, quoteIdent } from './dialects/index.mjs'
import { errorMessage } from './values.mjs'

/**
 * Data import / export helpers (D12):
 *  - Export to CSV (UTF-8 with BOM for Excel compatibility), JSON, SQL INSERT, or Excel SpreadsheetML (.xls)
 *  - Parse CSV previews and import CSV rows with explicit column mapping
 *
 * @typedef {import('../../src/core/types.ts').DbKind} DbKind
 * @typedef {import('./drivers/index.mjs').DriverConnection} DriverConnection
 */

/**
 * Escape one CSV cell (RFC 4180).
 * @param {unknown} v
 */
export function csvCell(v) {
  if (v === null || v === undefined) return ''
  const s = String(v)
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`
  return s
}

/**
 * Parse a single CSV line respecting double-quoted fields and escaped quotes ("").
 * @param {string} line
 * @returns {string[]}
 */
export function parseCsvLine(line) {
  /** @type {string[]} */
  const out = []
  let cur = ''
  let inQuote = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inQuote) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"'
          i++
        } else {
          inQuote = false
        }
      } else {
        cur += ch
      }
    } else if (ch === '"') {
      inQuote = true
    } else if (ch === ',') {
      out.push(cur)
      cur = ''
    } else {
      cur += ch
    }
  }
  out.push(cur)
  return out
}

/**
 * Format rows as SQL INSERT statements for `kind`.
 * @param {string[]} columns
 * @param {any[][]} rows
 * @param {DbKind} kind
 * @param {string} tableName
 * @param {string | undefined} schema
 */
export function formatRowsAsInsert(columns, rows, kind, tableName, schema) {
  const full = qualifyTable(kind, schema, tableName)
  const colList = columns.map(c => quoteIdent(kind, c)).join(', ')
  return rows.map(r => `INSERT INTO ${full} (${colList}) VALUES (${r.map(v => formatLiteral(v, kind)).join(', ')});`).join('\n')
}

/**
 * Format rows as Excel-openable SpreadsheetML 2003 XML (.xls) with zero external dependencies.
 * @param {string[]} columns
 * @param {any[][]} rows
 * @param {string} sheetName
 */
export function formatRowsAsExcelXml(columns, rows, sheetName = 'Sheet1') {
  const esc = (/** @type {unknown} */ s) =>
    String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c] || c))
  const safeName = esc(sheetName.slice(0, 31).replace(/[\\/?*[\]:]/g, '_'))
  const head = `<Row>${columns.map(c => `<Cell><Data ss:Type="String">${esc(c)}</Data></Cell>`).join('')}</Row>`
  const body = rows
    .map(
      r =>
        `<Row>${r
          .map(v => {
            if (v === null || v === undefined) return '<Cell/>'
            if (typeof v === 'number' && Number.isFinite(v)) return `<Cell><Data ss:Type="Number">${v}</Data></Cell>`
            return `<Cell><Data ss:Type="String">${esc(v)}</Data></Cell>`
          })
          .join('')}</Row>`,
    )
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<?mso-application progid="Excel.Sheet"?>\n<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="${safeName}"><Table>\n${head}\n${body}\n</Table></Worksheet></Workbook>`
}

/**
 * Export a result set or full table query to disk.
 * @param {{
 *   filePath: string,
 *   format: 'csv' | 'json' | 'sql' | 'excel',
 *   columns: string[],
 *   rows: any[][],
 *   kind: DbKind,
 *   tableName?: string,
 *   schema?: string,
 * }} opts
 */
export async function exportRowsToFile(opts) {
  const { filePath, format, columns, rows, kind } = opts
  const tbl = opts.tableName || 'exported_table'
  if (format === 'csv') {
    const content = '\uFEFF' + [columns.map(csvCell).join(','), ...rows.map(r => r.map(csvCell).join(','))].join('\r\n') + '\r\n'
    await writeFile(filePath, content, 'utf8')
  } else if (format === 'json') {
    const objs = rows.map(r => Object.fromEntries(columns.map((c, i) => [c, r[i]])))
    await writeFile(filePath, JSON.stringify(objs, null, 2), 'utf8')
  } else if (format === 'sql') {
    await writeFile(filePath, formatRowsAsInsert(columns, rows, kind, tbl, opts.schema) + '\n', 'utf8')
  } else if (format === 'excel') {
    await writeFile(filePath, formatRowsAsExcelXml(columns, rows, tbl), 'utf8')
  } else {
    throw new Error(`不支持的导出格式：${String(format)}`)
  }
  return { filePath, rowCount: rows.length }
}

/**
 * Read header + first N preview rows from a CSV file.
 * @param {string} filePath @param {number} [previewRows]
 */
export async function previewCsvFile(filePath, previewRows = 20) {
  const raw = await readFile(filePath, 'utf8')
  const cleaned = raw.replace(/^\uFEFF/, '')
  const lines = cleaned.split(/\r?\n/).filter(l => l.length > 0)
  if (!lines.length) return { headers: [], rows: [], totalLines: 0 }
  const headers = parseCsvLine(lines[0])
  const rows = lines.slice(1, 1 + previewRows).map(parseCsvLine)
  return { headers, rows, totalLines: lines.length - 1 }
}

/**
 * Stream-import a CSV file into a target table using explicit column mapping.
 * @param {{
 *   conn: DriverConnection,
 *   kind: DbKind,
 *   schema?: string,
 *   tableName: string,
 *   filePath: string,
 *   hasHeader?: boolean,
 *   mapping: Array<{ csvIndex: number, column: string }>,
 *   batchSize?: number,
 *   emptyAsNull?: boolean,
 *   onProgress?: (info: { inserted: number, failed: number }) => void,
 * }} opts
 */
export async function importCsvToTable(opts) {
  const batchSize = Math.max(1, Math.min(1000, opts.batchSize ?? 200))
  const full = qualifyTable(opts.kind, opts.schema, opts.tableName)
  const targetCols = opts.mapping.map(m => quoteIdent(opts.kind, m.column)).join(', ')
  let inserted = 0
  let failed = 0
  /** @type {string[]} */
  const errors = []
  /** @type {any[][]} */
  let buf = []

  const flush = async () => {
    if (!buf.length) return
    const batch = buf
    buf = []
    try {
      const tuples = batch.map(r => `(${r.map(v => formatLiteral(v, opts.kind)).join(', ')})`).join(', ')
      await opts.conn.query(`INSERT INTO ${full} (${targetCols}) VALUES ${tuples}`)
      inserted += batch.length
    } catch {
      for (const row of batch) {
        try {
          await opts.conn.query(`INSERT INTO ${full} (${targetCols}) VALUES (${row.map(v => formatLiteral(v, opts.kind)).join(', ')})`)
          inserted++
        } catch (err) {
          failed++
          if (errors.length < 20) errors.push(errorMessage(err))
        }
      }
    }
    opts.onProgress?.({ inserted, failed })
  }

  const rl = createInterface({ input: createReadStream(opts.filePath, 'utf8'), crlfDelay: Infinity })
  let lineNo = 0
  for await (const rawLine of rl) {
    const line = lineNo === 0 ? rawLine.replace(/^\uFEFF/, '') : rawLine
    lineNo++
    if (!line.trim()) continue
    if (lineNo === 1 && (opts.hasHeader ?? true)) continue
    const fields = parseCsvLine(line)
    const row = opts.mapping.map(m => {
      const v = fields[m.csvIndex] ?? ''
      return (opts.emptyAsNull ?? true) && v === '' ? null : v
    })
    buf.push(row)
    if (buf.length >= batchSize) await flush()
  }
  await flush()
  return { inserted, failed, errors }
}

/**
 * Helper to stream table export directly to CSV without holding the full table in RAM.
 * @param {{ conn: DriverConnection, kind: DbKind, schema?: string, tableName: string, filePath: string, batchSize?: number, onProgress?: (rows: number) => void }} opts
 */
export async function exportTableToCsvStream(opts) {
  const batchSize = Math.max(100, Math.min(5000, opts.batchSize ?? 1000))
  const full = qualifyTable(opts.kind, opts.schema, opts.tableName)
  const ws = createWriteStream(opts.filePath, 'utf8')
  ws.write('\uFEFF')
  let offset = 0
  let total = 0
  let headerWritten = false

  try {
    while (true) {
      const sql =
        opts.kind === 'dm'
          ? `SELECT * FROM ${full} OFFSET ${offset} ROWS FETCH NEXT ${batchSize} ROWS ONLY`
          : `SELECT * FROM ${full} LIMIT ${batchSize} OFFSET ${offset}`
      const res = await opts.conn.query(sql)
      if (!headerWritten && res.columns.length) {
        ws.write(res.columns.map(c => csvCell(c.name)).join(',') + '\r\n')
        headerWritten = true
      }
      if (!res.rows.length) break
      const chunk = res.rows.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n'
      if (!ws.write(chunk)) await new Promise(r => ws.once('drain', r))
      total += res.rows.length
      offset += res.rows.length
      opts.onProgress?.(total)
      if (res.rows.length < batchSize) break
    }
  } finally {
    await new Promise(resolve => ws.end(() => resolve(undefined)))
  }
  return { filePath: opts.filePath, rowCount: total }
}
