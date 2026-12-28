// @ts-check
import { num, parseTypeString, rowsToObjects, str } from './common.mjs'

/**
 * MySQL dialect: databases are the top level (catalog === schema).
 * @typedef {import('./index.mjs').Dialect} Dialect
 * @typedef {import('../../../src/core/types.ts').TableMeta} TableMeta
 * @typedef {import('../../../src/core/types.ts').ObjectSummary} ObjectSummary
 */

const SYSTEM_DBS = new Set(['information_schema', 'mysql', 'performance_schema', 'sys'])

/** @type {Dialect} */
export const mysqlDialect = {
  kind: 'mysql',
  levels: { hasCatalog: true, hasSchema: false, catalogLabel: '数据库', schemaLabel: '' },

  quoteIdent(name) {
    return '`' + String(name).replace(/`/g, '``') + '`'
  },

  async serverInfo(c) {
    const [row] = rowsToObjects(
      await c.query(
        'SELECT VERSION() AS v, @@character_set_server AS cs, @@lower_case_table_names AS lc, CURRENT_USER() AS u, DATABASE() AS db',
      ),
    )
    return {
      kind: 'mysql',
      version: str(row.v),
      charset: str(row.cs),
      caseSensitive: Number(row.lc) === 0,
      currentUser: str(row.u),
      currentSchema: row.db ? str(row.db) : undefined,
    }
  },

  async listCatalogs(c) {
    const r = await c.query('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME')
    return r.rows.map(x => String(x[0])).sort((a, b) => Number(SYSTEM_DBS.has(a)) - Number(SYSTEM_DBS.has(b)))
  },

  async listSchemas() {
    return []
  },

  async listObjects(c, { catalog, type }) {
    const db = catalog || ''
    /** @type {ObjectSummary[]} */
    let out = []
    if (type === 'table' || type === 'view') {
      const r = rowsToObjects(
        await c.query(
          `SELECT TABLE_NAME AS name, TABLE_COMMENT AS comment, TABLE_ROWS AS rows_est
             FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = ? AND TABLE_TYPE ${type === 'table' ? "IN ('BASE TABLE','SYSTEM VERSIONED')" : "= 'VIEW'"}
            ORDER BY TABLE_NAME`,
          [db],
        ),
      )
      out = r.map(x => ({ catalog: db, name: str(x.name), type, comment: str(x.comment) || undefined, rowsEstimate: num(x.rows_est) }))
    } else if (type === 'function' || type === 'procedure') {
      const r = rowsToObjects(
        await c.query(
          'SELECT ROUTINE_NAME AS name, ROUTINE_COMMENT AS comment FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE = ? ORDER BY ROUTINE_NAME',
          [db, type.toUpperCase()],
        ),
      )
      out = r.map(x => ({ catalog: db, name: str(x.name), type, comment: str(x.comment) || undefined }))
    } else if (type === 'trigger') {
      const r = await c.query('SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY TRIGGER_NAME', [db])
      out = r.rows.map(x => ({ catalog: db, name: String(x[0]), type }))
    }
    // MySQL has no sequences.
    return out
  },

  async readTable(c, { catalog, name }) {
    const db = catalog || ''
    const [tbl] = rowsToObjects(
      await c.query(
        `SELECT TABLE_COMMENT AS comment, ENGINE AS engine, TABLE_COLLATION AS collation, AUTO_INCREMENT AS ai
           FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
        [db, name],
      ),
    )
    if (!tbl) throw new Error(`表不存在：${db}.${name}`)

    const cols = rowsToObjects(
      await c.query(
        `SELECT COLUMN_NAME AS name, ORDINAL_POSITION AS pos, COLUMN_TYPE AS ctype, IS_NULLABLE AS nullable,
                COLUMN_DEFAULT AS def, EXTRA AS extra, COLUMN_COMMENT AS comment,
                CHARACTER_SET_NAME AS cs, COLLATION_NAME AS coll, GENERATION_EXPRESSION AS gen
           FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
        [db, name],
      ),
    )

    const idx = rowsToObjects(
      await c.query(
        `SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, SEQ_IN_INDEX AS seq, COLUMN_NAME AS col,
                COLLATION AS coll, SUB_PART AS sub_part, INDEX_TYPE AS method
           FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
        [db, name],
      ),
    )

    const fks = rowsToObjects(
      await c.query(
        `SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col, k.REFERENCED_TABLE_SCHEMA AS rschema,
                k.REFERENCED_TABLE_NAME AS rtable, k.REFERENCED_COLUMN_NAME AS rcol,
                r.UPDATE_RULE AS on_update, r.DELETE_RULE AS on_delete
           FROM information_schema.KEY_COLUMN_USAGE k
           JOIN information_schema.REFERENTIAL_CONSTRAINTS r
             ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
          WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
          ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
        [db, name],
      ),
    )

    /** @type {Array<Record<string, any>>} */
    let checks = []
    try {
      // MySQL 8.0.16+ only.
      checks = rowsToObjects(
        await c.query(
          `SELECT cc.CONSTRAINT_NAME AS name, cc.CHECK_CLAUSE AS expr
             FROM information_schema.CHECK_CONSTRAINTS cc
             JOIN information_schema.TABLE_CONSTRAINTS tc
               ON tc.CONSTRAINT_SCHEMA = cc.CONSTRAINT_SCHEMA AND tc.CONSTRAINT_NAME = cc.CONSTRAINT_NAME
            WHERE tc.TABLE_SCHEMA = ? AND tc.TABLE_NAME = ? AND tc.CONSTRAINT_TYPE = 'CHECK'`,
          [db, name],
        ),
      )
    } catch {
      checks = []
    }

    /** @type {TableMeta} */
    const meta = {
      kind: 'mysql',
      catalog: db,
      name,
      comment: str(tbl.comment) || undefined,
      columns: cols.map(x => {
        const extra = str(x.extra).toLowerCase()
        const isGenerated = /generated/.test(extra) && !!x.gen
        return {
          name: str(x.name),
          ordinal: Number(x.pos),
          type: parseTypeString(str(x.ctype)),
          nullable: x.nullable === 'YES',
          defaultExpr: normaliseMysqlDefault(x.def, extra),
          autoIncrement: extra.includes('auto_increment'),
          comment: str(x.comment) || undefined,
          charset: x.cs ? str(x.cs) : undefined,
          collation: x.coll ? str(x.coll) : undefined,
          generatedExpr: isGenerated ? str(x.gen) : null,
        }
      }),
      primaryKey: null,
      indexes: [],
      foreignKeys: [],
      checks: checks.map(x => ({ name: str(x.name), expr: str(x.expr) })),
      extra: {
        engine: tbl.engine ? str(tbl.engine) : null,
        collation: tbl.collation ? str(tbl.collation) : null,
        autoIncrement: num(tbl.ai),
      },
    }

    /** @type {Map<string, import('../../../src/core/types.ts').IndexMeta>} */
    const byName = new Map()
    for (const x of idx) {
      const n = str(x.name)
      let im = byName.get(n)
      if (!im) {
        im = { name: n, columns: [], unique: Number(x.non_unique) === 0, primary: n === 'PRIMARY', method: str(x.method).toLowerCase() || undefined }
        byName.set(n, im)
      }
      im.columns.push({ name: str(x.col), desc: x.coll === 'D', prefixLength: num(x.sub_part) })
    }
    for (const im of byName.values()) {
      if (im.primary) meta.primaryKey = { name: 'PRIMARY', columns: im.columns.map(c => c.name) }
      else meta.indexes.push(im)
    }

    /** @type {Map<string, import('../../../src/core/types.ts').ForeignKeyMeta>} */
    const fkByName = new Map()
    for (const x of fks) {
      const n = str(x.name)
      let fk = fkByName.get(n)
      if (!fk) {
        fk = { name: n, columns: [], refSchema: str(x.rschema), refTable: str(x.rtable), refColumns: [], onDelete: str(x.on_delete), onUpdate: str(x.on_update) }
        fkByName.set(n, fk)
      }
      fk.columns.push(str(x.col))
      fk.refColumns.push(str(x.rcol))
    }
    meta.foreignKeys = [...fkByName.values()]
    return meta
  },

  async objectDdl(c, { catalog, name, type }) {
    const q = `${this.quoteIdent(catalog || '')}.${this.quoteIdent(name)}`
    const kw = { table: 'TABLE', view: 'VIEW', function: 'FUNCTION', procedure: 'PROCEDURE', trigger: 'TRIGGER' }[type]
    if (!kw) throw new Error('MySQL 不支持该对象类型')
    const r = await c.query(`SHOW CREATE ${kw} ${q}`)
    // The DDL column position differs per object type (e.g. FUNCTION puts sql_mode first).
    const ddlIdx = r.columns.findIndex(col => /^create (table|view|function|procedure)$|^sql original statement$/i.test(col.name))
    const row = r.rows[0] || []
    return String(row[ddlIdx >= 0 ? ddlIdx : 1] ?? '')
  },
}

/**
 * information_schema.COLUMN_DEFAULT differs between 5.7 and 8.0 (8.0 reports expressions for
 * DEFAULT_GENERATED). Return null when there is no default, the literal otherwise.
 * @param {unknown} def @param {string} extra
 */
function normaliseMysqlDefault(def, extra) {
  if (def === null || def === undefined) return null
  const s = String(def)
  if (/default_generated/.test(extra) || /^(current_timestamp|now\(|null$)/i.test(s) || /^b'[01]+'/i.test(s)) return s
  return /^-?\d+(\.\d+)?$/.test(s) ? s : `'${s.replace(/'/g, "''")}'`
}
