// @ts-check
import { num, parseTypeString, rowsToObjects, str, typeFromParts } from './common.mjs'

/**
 * 虚谷数据库 (XuguDB) dialect.
 * Hierarchy: catalog (ALL_DATABASES) → schema (ALL_SCHEMAS) → object (ALL_TABLES / ALL_VIEWS / ...).
 * System dictionary largely follows Oracle-style ALL_* views (unquoted identifiers fold to upper case).
 * Default port 5138, default DB `SYSTEM`, default user `SYSDBA`.
 *
 * @typedef {import('./index.mjs').Dialect} Dialect
 * @typedef {import('../../../src/core/types.ts').TableMeta} TableMeta
 * @typedef {import('../../../src/core/types.ts').ObjectSummary} ObjectSummary
 */

const SYSTEM_SCHEMAS = new Set(['SYS', 'SYSSSO', 'SYSAUDITOR', 'PUBLIC'])

/** @type {Dialect} */
export const xuguDialect = {
  kind: 'xugu',
  levels: { hasCatalog: true, hasSchema: true, catalogLabel: '数据库', schemaLabel: '模式' },

  quoteIdent(name) {
    return '"' + String(name).replace(/"/g, '""') + '"'
  },

  async serverInfo(c) {
    const version = (await firstValue(c, 'SELECT VERSION()')) ?? (await firstValue(c, 'SELECT PRODUCT_VERSION FROM ALL_SYSTEM_INFO'))
    const user = await firstValue(c, 'SELECT CURRENT_USER')
    const schema = await firstValue(c, 'SELECT CURRENT_SCHEMA')
    const db = await firstValue(c, 'SELECT CURRENT_DATABASE')
    const caseSensitive = await firstValue(c, "SELECT CASE WHEN 'a' = 'A' THEN 0 ELSE 1 END")
    return {
      kind: 'xugu',
      version: str(version) || 'XuguDB',
      currentUser: user ? str(user) : undefined,
      currentSchema: schema ? str(schema) : 'SYSDBA',
      charset: 'UTF-8',
      caseSensitive: caseSensitive == null ? undefined : Number(caseSensitive) === 1,
      compatMode: db ? `库: ${str(db)}` : undefined,
    }
  },

  async listCatalogs(c) {
    try {
      const r = await c.query('SELECT DB_NAME FROM ALL_DATABASES ORDER BY DB_NAME')
      if (r.rows.length) return r.rows.map(x => String(x[0]))
    } catch {
      // Fallback for non-admin accounts that cannot read ALL_DATABASES
    }
    const cur = await firstValue(c, 'SELECT CURRENT_DATABASE')
    return cur ? [str(cur)] : ['SYSTEM']
  },

  async listSchemas(c) {
    try {
      const r = await c.query('SELECT SCHEMA_NAME FROM ALL_SCHEMAS ORDER BY SCHEMA_NAME')
      return r.rows.map(x => String(x[0])).sort((a, b) => Number(SYSTEM_SCHEMAS.has(a.toUpperCase())) - Number(SYSTEM_SCHEMAS.has(b.toUpperCase())))
    } catch {
      const cur = await firstValue(c, 'SELECT CURRENT_SCHEMA')
      return cur ? [str(cur)] : ['SYSDBA']
    }
  },

  async listObjects(c, { schema, type }) {
    const owner = (schema || 'SYSDBA').toUpperCase()
    /** @type {Array<Record<string, any>>} */
    let rows = []
    if (type === 'table') {
      rows = rowsToObjects(
        await c
          .query(
            `SELECT t.TABLE_NAME AS NAME, t.COMMENTS AS CMT, t.ROW_NUM AS ROWS_EST
               FROM ALL_TABLES t
              WHERE UPPER(COALESCE(t.SCHEMA_NAME, t.OWNER, '')) = ?
                AND UPPER(COALESCE(t.TABLE_TYPE, 'BASE TABLE')) NOT IN ('VIEW','SYSTEM TABLE')
              ORDER BY t.TABLE_NAME`,
            [owner],
          )
          .catch(() =>
            c.query('SELECT TABLE_NAME AS NAME FROM ALL_TABLES WHERE UPPER(OWNER) = ? ORDER BY TABLE_NAME', [owner]),
          ),
      )
    } else if (type === 'view') {
      rows = rowsToObjects(
        await c
          .query('SELECT VIEW_NAME AS NAME FROM ALL_VIEWS WHERE UPPER(COALESCE(SCHEMA_NAME, OWNER, \'\')) = ? ORDER BY VIEW_NAME', [owner])
          .catch(() => c.query('SELECT TABLE_NAME AS NAME FROM ALL_TABLES WHERE UPPER(TABLE_TYPE) = \'VIEW\' ORDER BY TABLE_NAME')),
      )
    } else if (type === 'procedure' || type === 'function') {
      rows = rowsToObjects(
        await c
          .query(
            'SELECT PROC_NAME AS NAME FROM ALL_PROCEDURES WHERE UPPER(COALESCE(SCHEMA_NAME, OWNER, \'\')) = ? AND UPPER(COALESCE(PROC_TYPE, ?)) = ? ORDER BY PROC_NAME',
            [owner, type.toUpperCase(), type.toUpperCase()],
          )
          .catch(() => []),
      )
    } else if (type === 'trigger') {
      rows = rowsToObjects(
        await c.query('SELECT TRIG_NAME AS NAME FROM ALL_TRIGGERS WHERE UPPER(COALESCE(SCHEMA_NAME, OWNER, \'\')) = ? ORDER BY TRIG_NAME', [owner]).catch(() => []),
      )
    } else if (type === 'sequence') {
      rows = rowsToObjects(
        await c
          .query('SELECT SEQUENCE_NAME AS NAME FROM ALL_SEQUENCES WHERE UPPER(COALESCE(SEQUENCE_OWNER, OWNER, \'\')) = ? ORDER BY SEQUENCE_NAME', [owner])
          .catch(() => []),
      )
    }
    return rows.map(
      x => /** @type {ObjectSummary} */ ({ schema: schema || owner, name: str(x.name), type, comment: x.cmt ? str(x.cmt) : undefined, rowsEstimate: num(x.rows_est) }),
    )
  },

  async readTable(c, { catalog, schema, name }) {
    const owner = (schema || 'SYSDBA').toUpperCase()
    const tblRes = rowsToObjects(
      await c
        .query(
          `SELECT t.TABLE_ID AS TID, t.TABLE_NAME AS NAME, t.COMMENTS AS CMT
             FROM ALL_TABLES t
            WHERE UPPER(t.TABLE_NAME) = ? AND UPPER(COALESCE(t.SCHEMA_NAME, t.OWNER, ?)) = ?`,
          [name.toUpperCase(), owner, owner],
        )
        .catch(() =>
          c.query('SELECT TABLE_ID AS TID, TABLE_NAME AS NAME FROM ALL_TABLES WHERE UPPER(TABLE_NAME) = ?', [name.toUpperCase()]),
        ),
    )
    const tbl = tblRes[0]
    if (!tbl) throw new Error(`虚谷表不存在：${owner}.${name}`)

    const cols = rowsToObjects(
      await c
        .query(
          `SELECT c.COL_NAME AS NAME, c.COL_NO AS POS, c.TYPE_NAME AS DTYPE,
                  c.SCALE AS SCALE, c.PRECISION AS PREC, c.NOT_NULL AS NOT_NULL,
                  c.DEF_VAL AS DEF, c.IS_SERIAL AS IS_SERIAL, c.COMMENTS AS CMT
             FROM ALL_COLUMNS c
            WHERE c.TABLE_ID = ?
            ORDER BY c.COL_NO`,
          [tbl.tid],
        )
        .catch(() =>
          c.query(
            `SELECT COLUMN_NAME AS NAME, COLUMN_ID AS POS, DATA_TYPE AS DTYPE,
                    DATA_LENGTH AS PREC, DATA_SCALE AS SCALE, NULLABLE AS NULLABLE,
                    DATA_DEFAULT AS DEF, COMMENTS AS CMT
               FROM ALL_TAB_COLUMNS
              WHERE UPPER(TABLE_NAME) = ?
              ORDER BY COLUMN_ID`,
            [name.toUpperCase()],
          ),
        ),
    )

    const cons = rowsToObjects(
      await c
        .query(
          `SELECT CONSTRAINT_NAME AS NAME, CONSTRAINT_TYPE AS CTYPE, DEF_VAL AS COND, COL_NAMES AS COLS,
                  REF_TABLE_NAME AS RTABLE, REF_COL_NAMES AS RCOLS
             FROM ALL_CONSTRAINTS
            WHERE UPPER(TABLE_NAME) = ?`,
          [name.toUpperCase()],
        )
        .catch(() => []),
    )

    const idx = rowsToObjects(
      await c
        .query(
          `SELECT INDEX_NAME AS NAME, UNIQUENESS AS UNIQ, INDEX_TYPE AS ITYPE, COL_NAMES AS COLS
             FROM ALL_INDEXES
            WHERE UPPER(TABLE_NAME) = ?`,
          [name.toUpperCase()],
        )
        .catch(() => []),
    )

    /** @type {TableMeta} */
    const meta = {
      kind: 'xugu',
      catalog,
      schema: schema || owner,
      name: str(tbl.name) || name,
      comment: tbl.cmt ? str(tbl.cmt) : undefined,
      columns: cols.map((x, idxPos) => {
        const dtype = str(x.dtype)
        const parsed = dtype.includes('(')
          ? parseTypeString(dtype)
          : typeFromParts({ name: dtype, length: num(x.prec), precision: num(x.prec), scale: num(x.scale) })
        const nullable =
          x.not_null !== undefined
            ? !(x.not_null === true || Number(x.not_null) === 1 || str(x.not_null).toUpperCase() === 'Y')
            : str(x.nullable).toUpperCase() !== 'N'
        const isSerial = x.is_serial === true || Number(x.is_serial) === 1 || /serial|identity/i.test(str(x.def))
        return {
          name: str(x.name),
          ordinal: num(x.pos) ?? idxPos + 1,
          type: parsed,
          nullable,
          defaultExpr: x.def == null || str(x.def).trim() === '' ? null : str(x.def).trim(),
          autoIncrement: isSerial,
          identity: isSerial ? { start: 1, step: 1 } : null,
          comment: x.cmt ? str(x.cmt) : undefined,
        }
      }),
      primaryKey: null,
      indexes: [],
      foreignKeys: [],
      checks: [],
      extra: {},
    }

    const consNames = new Set()
    for (const k of cons) {
      const ct = str(k.ctype).toUpperCase()
      const cname = str(k.name)
      const colList = str(k.cols) ? str(k.cols).split(',').map(s => s.trim()).filter(Boolean) : []
      if (ct === 'P' || ct === 'PRIMARY KEY') {
        meta.primaryKey = { name: cname, columns: colList }
        consNames.add(cname)
      } else if (ct === 'U' || ct === 'UNIQUE') {
        meta.indexes.push({ name: cname, columns: colList.map(col => ({ name: col })), unique: true, primary: false })
        consNames.add(cname)
      } else if (ct === 'R' || ct === 'FOREIGN KEY') {
        const refCols = str(k.rcols) ? str(k.rcols).split(',').map(s => s.trim()).filter(Boolean) : []
        meta.foreignKeys.push({ name: cname, columns: colList, refTable: str(k.rtable), refColumns: refCols })
      } else if (ct === 'C' || ct === 'CHECK') {
        if (k.cond) meta.checks.push({ name: cname, expr: str(k.cond) })
      }
    }

    for (const ix of idx) {
      const iname = str(ix.name)
      if (consNames.has(iname)) continue
      const colList = str(ix.cols) ? str(ix.cols).split(',').map(s => s.trim()).filter(Boolean) : []
      if (!colList.length) continue
      meta.indexes.push({
        name: iname,
        columns: colList.map(col => ({ name: col })),
        unique: str(ix.uniq).toUpperCase() === 'UNIQUE' || ix.uniq === true || Number(ix.uniq) === 1,
        primary: false,
        method: str(ix.itype).toLowerCase() || undefined,
      })
    }

    return meta
  },

  async objectDdl(c, { catalog, schema, name, type }) {
    if (type === 'table') {
      const meta = await this.readTable(c, { catalog, schema, name })
      const { generateCreateTableSql } = await import('./ddl.mjs')
      return generateCreateTableSql(meta, 'xugu').join(';\n') + ';'
    }
    if (type === 'view') {
      const def = await firstValue(c, 'SELECT DEFINE FROM ALL_VIEWS WHERE UPPER(VIEW_NAME) = ?', [name.toUpperCase()])
      return def ? `CREATE OR REPLACE VIEW ${this.quoteIdent(schema || 'SYSDBA')}.${this.quoteIdent(name)} AS\n${str(def)}` : ''
    }
    if (type === 'procedure' || type === 'function') {
      return str(await firstValue(c, 'SELECT DEFINE FROM ALL_PROCEDURES WHERE UPPER(PROC_NAME) = ?', [name.toUpperCase()]))
    }
    if (type === 'trigger') {
      return str(await firstValue(c, 'SELECT DEFINE FROM ALL_TRIGGERS WHERE UPPER(TRIG_NAME) = ?', [name.toUpperCase()]))
    }
    if (type === 'sequence') {
      return `CREATE SEQUENCE ${this.quoteIdent(schema || 'SYSDBA')}.${this.quoteIdent(name)};`
    }
    return ''
  },
}

/** @param {import('./index.mjs').DriverConnection} c @param {string} sql @param {unknown[]} [params] */
async function firstValue(c, sql, params = []) {
  try {
    const r = await c.query(sql, params)
    return r.rows[0]?.[0] ?? null
  } catch {
    return null
  }
}
