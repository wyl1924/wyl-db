// @ts-check
import { num, rowsToObjects, str, typeFromParts } from './common.mjs'

/**
 * 达梦 DM8 dialect. DM has no database level: an instance holds schemas (≈ users), catalog views are
 * Oracle-style (ALL_TABLES, ALL_TAB_COLUMNS, ALL_CONSTRAINTS ...).
 *
 * Instance parameters that change DDL semantics are read in serverInfo():
 *  - CASE_SENSITIVE: unquoted identifiers fold to upper case; quoted ones are exact.
 *  - LENGTH_IN_CHAR: VARCHAR(n) counts characters (1) or bytes (0, default).
 *
 * @typedef {import('./index.mjs').Dialect} Dialect
 * @typedef {import('../../../src/core/types.ts').TableMeta} TableMeta
 * @typedef {import('../../../src/core/types.ts').ObjectSummary} ObjectSummary
 */

const SYSTEM_SCHEMAS = new Set(['SYS', 'SYSDBA', 'SYSAUDITOR', 'SYSSSO', 'CTISYS', 'SYSJOB', 'SYS_DBA'])

/** @type {Dialect} */
export const dmDialect = {
  kind: 'dm',
  levels: { hasCatalog: false, hasSchema: true, catalogLabel: '', schemaLabel: '模式' },

  quoteIdent(name) {
    return '"' + String(name).replace(/"/g, '""') + '"'
  },

  async serverInfo(c) {
    const version = await firstValue(c, 'SELECT BANNER FROM V$VERSION WHERE ROWNUM = 1')
    const user = await firstValue(c, 'SELECT USER FROM DUAL')
    const schema = await firstValue(c, "SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') FROM DUAL")
    const caseFlag = await firstValue(c, 'SELECT SF_GET_CASE_SENSITIVE_FLAG() FROM DUAL')
    const unicode = await firstValue(c, 'SELECT SF_GET_UNICODE_FLAG() FROM DUAL')
    // LENGTH_IN_CHAR / COMPATIBLE_MODE: V$OPTION on recent builds, V$DM_INI as a fallback.
    const lengthInChar =
      (await firstValue(c, "SELECT PARA_VALUE FROM V$OPTION WHERE PARA_NAME = 'LENGTH_IN_CHAR'")) ??
      (await firstValue(c, "SELECT PARA_VALUE FROM V$DM_INI WHERE PARA_NAME = 'LENGTH_IN_CHAR'"))
    const compat = await firstValue(c, "SELECT PARA_VALUE FROM V$DM_INI WHERE PARA_NAME = 'COMPATIBLE_MODE'")
    return {
      kind: 'dm',
      version: str(version) || 'DM',
      currentUser: user ? str(user) : undefined,
      currentSchema: schema ? str(schema) : undefined,
      caseSensitive: caseFlag == null ? undefined : Number(caseFlag) === 1,
      lengthInChar: lengthInChar == null ? undefined : Number(lengthInChar) === 1,
      charset: unicode == null ? undefined : ({ 0: 'GB18030', 1: 'UTF-8', 2: 'EUC-KR' }[Number(unicode)] ?? String(unicode)),
      compatMode: compat == null ? undefined : dmCompatLabel(Number(compat)),
    }
  },

  async listCatalogs() {
    return []
  },

  async listSchemas(c) {
    const r = await c.query("SELECT NAME FROM SYSOBJECTS WHERE TYPE$ = 'SCH' ORDER BY NAME")
    return r.rows.map(x => String(x[0])).sort((a, b) => Number(SYSTEM_SCHEMAS.has(a)) - Number(SYSTEM_SCHEMAS.has(b)))
  },

  async listObjects(c, { schema, type }) {
    const owner = schema || ''
    /** @type {Array<Record<string, any>>} */
    let rows = []
    if (type === 'table') {
      rows = rowsToObjects(
        await c.query(
          `SELECT t.TABLE_NAME AS NAME, m.COMMENTS AS CMT, t.NUM_ROWS AS ROWS_EST
             FROM ALL_TABLES t
             LEFT JOIN ALL_TAB_COMMENTS m ON m.OWNER = t.OWNER AND m.TABLE_NAME = t.TABLE_NAME
            WHERE t.OWNER = ? ORDER BY t.TABLE_NAME`,
          [owner],
        ),
      )
    } else if (type === 'view') {
      rows = rowsToObjects(await c.query('SELECT VIEW_NAME AS NAME FROM ALL_VIEWS WHERE OWNER = ? ORDER BY VIEW_NAME', [owner]))
    } else if (type === 'function' || type === 'procedure') {
      rows = rowsToObjects(
        await c.query('SELECT OBJECT_NAME AS NAME FROM ALL_OBJECTS WHERE OWNER = ? AND OBJECT_TYPE = ? ORDER BY OBJECT_NAME', [owner, type.toUpperCase()]),
      )
    } else if (type === 'trigger') {
      rows = rowsToObjects(await c.query('SELECT TRIGGER_NAME AS NAME FROM ALL_TRIGGERS WHERE OWNER = ? ORDER BY TRIGGER_NAME', [owner]))
    } else if (type === 'sequence') {
      rows = rowsToObjects(await c.query('SELECT SEQUENCE_NAME AS NAME FROM ALL_SEQUENCES WHERE SEQUENCE_OWNER = ? ORDER BY SEQUENCE_NAME', [owner]))
    }
    return rows.map(x => /** @type {ObjectSummary} */ ({ schema: owner, name: str(x.name), type, comment: x.cmt ? str(x.cmt) : undefined, rowsEstimate: num(x.rows_est) }))
  },

  async readTable(c, { schema, name }) {
    const owner = schema || ''
    const [tbl] = rowsToObjects(
      await c.query(
        `SELECT t.TABLE_NAME AS NAME, t.TABLESPACE_NAME AS TS, m.COMMENTS AS CMT
           FROM ALL_TABLES t LEFT JOIN ALL_TAB_COMMENTS m ON m.OWNER = t.OWNER AND m.TABLE_NAME = t.TABLE_NAME
          WHERE t.OWNER = ? AND t.TABLE_NAME = ?`,
        [owner, name],
      ),
    )
    if (!tbl) throw new Error(`表不存在：${owner}.${name}`)

    const cols = rowsToObjects(
      await c.query(
        `SELECT c.COLUMN_NAME AS NAME, c.COLUMN_ID AS POS, c.DATA_TYPE AS DTYPE, c.DATA_LENGTH AS DLEN,
                c.CHAR_LENGTH AS CLEN, c.CHAR_USED AS CUSED, c.DATA_PRECISION AS PREC, c.DATA_SCALE AS SCALE,
                c.NULLABLE AS NULLABLE, c.DATA_DEFAULT AS DEF, m.COMMENTS AS CMT
           FROM ALL_TAB_COLUMNS c
           LEFT JOIN ALL_COL_COMMENTS m ON m.OWNER = c.OWNER AND m.TABLE_NAME = c.TABLE_NAME AND m.COLUMN_NAME = c.COLUMN_NAME
          WHERE c.OWNER = ? AND c.TABLE_NAME = ? ORDER BY c.COLUMN_ID`,
        [owner, name],
      ),
    )

    const identityCols = await readIdentityColumns(c, owner, name)

    const cons = rowsToObjects(
      await c.query(
        `SELECT k.CONSTRAINT_NAME AS NAME, k.CONSTRAINT_TYPE AS CTYPE, k.SEARCH_CONDITION AS COND,
                k.R_OWNER AS ROWNER, k.R_CONSTRAINT_NAME AS RNAME, k.DELETE_RULE AS DEL,
                cc.COLUMN_NAME AS COL, cc.POSITION AS POS
           FROM ALL_CONSTRAINTS k
           LEFT JOIN ALL_CONS_COLUMNS cc ON cc.OWNER = k.OWNER AND cc.CONSTRAINT_NAME = k.CONSTRAINT_NAME
          WHERE k.OWNER = ? AND k.TABLE_NAME = ?
          ORDER BY k.CONSTRAINT_NAME, cc.POSITION`,
        [owner, name],
      ),
    )

    const idx = rowsToObjects(
      await c.query(
        `SELECT i.INDEX_NAME AS NAME, i.UNIQUENESS AS UNIQ, i.INDEX_TYPE AS ITYPE, ic.COLUMN_NAME AS COL,
                ic.COLUMN_POSITION AS POS, ic.DESCEND AS DESCEND
           FROM ALL_INDEXES i
           JOIN ALL_IND_COLUMNS ic ON ic.INDEX_OWNER = i.OWNER AND ic.INDEX_NAME = i.INDEX_NAME
          WHERE i.TABLE_OWNER = ? AND i.TABLE_NAME = ?
          ORDER BY i.INDEX_NAME, ic.COLUMN_POSITION`,
        [owner, name],
      ),
    )

    /** @type {TableMeta} */
    const meta = {
      kind: 'dm',
      schema: owner,
      name,
      comment: tbl.cmt ? str(tbl.cmt) : undefined,
      columns: cols.map(x => {
        const charUnit = str(x.cused) === 'C' ? 'char' : str(x.cused) === 'B' ? 'byte' : undefined
        const len = charUnit === 'char' ? num(x.clen) : num(x.dlen)
        const ident = identityCols.get(str(x.name))
        return {
          name: str(x.name),
          ordinal: Number(x.pos),
          type: typeFromParts({ name: str(x.dtype), length: len, precision: num(x.prec), scale: num(x.scale), lengthUnit: charUnit }),
          nullable: str(x.nullable) !== 'N',
          defaultExpr: x.def == null || str(x.def).trim() === '' ? null : str(x.def).trim(),
          autoIncrement: !!ident,
          identity: ident || null,
          comment: x.cmt ? str(x.cmt) : undefined,
        }
      }),
      primaryKey: null,
      indexes: [],
      foreignKeys: [],
      checks: [],
      extra: { tablespace: tbl.ts ? str(tbl.ts) : null },
    }

    /** @type {Map<string, {type: string, cols: string[], cond: string, rOwner: string, rName: string, del: string}>} */
    const byCons = new Map()
    for (const x of cons) {
      const n = str(x.name)
      let e = byCons.get(n)
      if (!e) {
        e = { type: str(x.ctype), cols: [], cond: str(x.cond), rOwner: str(x.rowner), rName: str(x.rname), del: str(x.del) }
        byCons.set(n, e)
      }
      if (x.col) e.cols.push(str(x.col))
    }
    const consIndexNames = new Set()
    for (const [n, e] of byCons) {
      if (e.type === 'P') {
        meta.primaryKey = { name: n, columns: e.cols }
        consIndexNames.add(n)
      } else if (e.type === 'C') {
        // DM stores NOT NULL as implicit check constraints; skip them.
        if (!/^\s*"?[\w$#]+"?\s+IS\s+NOT\s+NULL\s*$/i.test(e.cond)) meta.checks.push({ name: n, expr: e.cond })
      } else if (e.type === 'R') {
        const ref = await referencedKey(c, e.rOwner, e.rName)
        meta.foreignKeys.push({ name: n, columns: e.cols, refSchema: e.rOwner, refTable: ref.table, refColumns: ref.columns, onDelete: e.del || undefined })
      } else if (e.type === 'U') {
        meta.indexes.push({ name: n, columns: e.cols.map(col => ({ name: col })), unique: true, primary: false })
        consIndexNames.add(n)
      }
    }

    /** @type {Map<string, import('../../../src/core/types.ts').IndexMeta>} */
    const byIdx = new Map()
    for (const x of idx) {
      const n = str(x.name)
      let im = byIdx.get(n)
      if (!im) {
        im = { name: n, columns: [], unique: str(x.uniq) === 'UNIQUE', primary: false, method: str(x.itype).toLowerCase() || undefined }
        byIdx.set(n, im)
      }
      im.columns.push({ name: str(x.col), desc: str(x.descend) === 'DESC' })
    }
    const pkCols = meta.primaryKey?.columns.join(',')
    for (const im of byIdx.values()) {
      if (consIndexNames.has(im.name)) continue
      // DM backs PK / UNIQUE constraints with system-named indexes (INDEX33555xxx); drop duplicates.
      const colKey = im.columns.map(x => x.name).join(',')
      if (im.unique && (colKey === pkCols || meta.indexes.some(u => u.columns.map(x => x.name).join(',') === colKey))) continue
      meta.indexes.push(im)
    }
    return meta
  },

  async objectDdl(c, { schema, name, type }) {
    const kw = { table: 'TABLE', view: 'VIEW', function: 'FUNCTION', procedure: 'PROCEDURE', trigger: 'TRIGGER', sequence: 'SEQUENCE' }[type]
    const v = await firstValue(c, 'SELECT DBMS_METADATA.GET_DDL(?, ?, ?) FROM DUAL', [kw, name, schema || ''], true)
    return str(v)
  },
}

/**
 * @param {import('./index.mjs').DriverConnection} c
 * @param {string} sql @param {unknown[]} [params] @param {boolean} [throwOnError]
 */
async function firstValue(c, sql, params = [], throwOnError = false) {
  try {
    const r = await c.query(sql, params)
    return r.rows[0]?.[0] ?? null
  } catch (err) {
    if (throwOnError) throw err
    return null
  }
}

/** @param {number} n */
function dmCompatLabel(n) {
  return { 0: '无', 1: 'SQL92', 2: 'Oracle', 3: 'MS SQL Server', 4: 'MySQL', 5: 'DM6', 6: 'Teradata', 7: 'PG' }[n] ?? String(n)
}

/**
 * Identity columns: SYSCOLUMNS.INFO2 bit 0 marks IDENTITY; seed/increment via IDENT_SEED / IDENT_INCR.
 * @param {import('./index.mjs').DriverConnection} c @param {string} owner @param {string} table
 * @returns {Promise<Map<string, {start: number, step: number}>>}
 */
async function readIdentityColumns(c, owner, table) {
  /** @type {Map<string, {start: number, step: number}>} */
  const out = new Map()
  try {
    const r = await c.query(
      `SELECT col.NAME FROM SYSCOLUMNS col
         JOIN SYSOBJECTS tab ON tab.ID = col.ID AND tab.SUBTYPE$ = 'UTAB'
         JOIN SYSOBJECTS sch ON sch.ID = tab.SCHID AND sch.TYPE$ = 'SCH'
        WHERE sch.NAME = ? AND tab.NAME = ? AND BITAND(col.INFO2, 1) = 1`,
      [owner, table],
    )
    if (!r.rows.length) return out
    const full = `${owner}.${table}`
    const seed = num(await firstValue(c, 'SELECT IDENT_SEED(?) FROM DUAL', [full])) ?? 1
    const step = num(await firstValue(c, 'SELECT IDENT_INCR(?) FROM DUAL', [full])) ?? 1
    for (const row of r.rows) out.set(String(row[0]), { start: seed, step })
  } catch {
    // Older builds without these catalog columns: treat as no identity.
  }
  return out
}

/**
 * @param {import('./index.mjs').DriverConnection} c @param {string} owner @param {string} consName
 */
async function referencedKey(c, owner, consName) {
  const r = rowsToObjects(
    await c.query(
      `SELECT k.TABLE_NAME AS TNAME, cc.COLUMN_NAME AS COL FROM ALL_CONSTRAINTS k
         JOIN ALL_CONS_COLUMNS cc ON cc.OWNER = k.OWNER AND cc.CONSTRAINT_NAME = k.CONSTRAINT_NAME
        WHERE k.OWNER = ? AND k.CONSTRAINT_NAME = ? ORDER BY cc.POSITION`,
      [owner, consName],
    ),
  )
  return { table: r[0] ? str(r[0].tname) : '', columns: r.map(x => str(x.col)) }
}
