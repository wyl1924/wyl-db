// @ts-check
import { num, parseTypeString, rowsToObjects, str } from './common.mjs'

/**
 * 人大金仓 KingbaseES dialect (PostgreSQL wire protocol, default port 54321).
 * Supports catalog → schema → object hierarchy.
 * Detects compatibility mode (`database_mode`: pg / oracle / mysql) on connect.
 *
 * @typedef {import('./index.mjs').Dialect} Dialect
 * @typedef {import('../../../src/core/types.ts').TableMeta} TableMeta
 * @typedef {import('../../../src/core/types.ts').ObjectSummary} ObjectSummary
 */

const SYSTEM_SCHEMAS = new Set([
  'pg_catalog',
  'pg_toast',
  'information_schema',
  'sys_catalog',
  'sys',
  'sysmac',
  'sys_toast',
  'dbms_alert',
  'dbms_assert',
  'dbms_output',
  'dbms_pipe',
  'dbms_random',
  'dbms_utility',
  'utl_file',
  'xlog_record_read',
  'anon',
  'perf',
  'src_restrict',
])

/** @type {Dialect} */
export const kingbaseDialect = {
  kind: 'kingbase',
  levels: { hasCatalog: true, hasSchema: true, catalogLabel: '数据库', schemaLabel: '模式' },

  quoteIdent(name) {
    return '"' + String(name).replace(/"/g, '""') + '"'
  },

  async serverInfo(c) {
    const version = await firstValue(c, 'SELECT version()')
    const [row] = rowsToObjects(
      await c.query(
        'SELECT current_user AS u, current_schema() AS s, current_database() AS db, pg_encoding_to_char(encoding) AS enc FROM pg_database WHERE datname = current_database()',
      ),
    )
    // KingbaseES exposes database_mode ('pg' / 'oracle' / 'mysql') on V8R6+; ignore cleanly on pure PG.
    const mode =
      (await firstValue(c, 'SHOW database_mode')) ??
      (await firstValue(c, 'SELECT setting FROM pg_settings WHERE name = $1', ['ora_input_emptystr_isnull']))
    const compatMode =
      mode == null
        ? 'pg'
        : mode === 'on'
          ? 'oracle'
          : mode === 'off'
            ? 'pg'
            : String(mode).toLowerCase()
    return {
      kind: 'kingbase',
      version: str(version) || 'KingbaseES',
      compatMode,
      caseSensitive: compatMode === 'oracle' ? undefined : true,
      charset: row?.enc ? str(row.enc) : 'UTF8',
      currentUser: row?.u ? str(row.u) : undefined,
      currentSchema: row?.s ? str(row.s) : 'public',
    }
  },

  async listCatalogs(c) {
    const r = await c.query(
      'SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname',
    )
    return r.rows.map(x => String(x[0]))
  },

  async listSchemas(c) {
    const r = await c.query(
      "SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg_temp_%' AND nspname NOT LIKE 'pg_toast_temp_%' ORDER BY nspname",
    )
    return r.rows
      .map(x => String(x[0]))
      .sort((a, b) => Number(SYSTEM_SCHEMAS.has(a)) - Number(SYSTEM_SCHEMAS.has(b)))
  },

  async listObjects(c, { schema, type }) {
    const ns = schema || 'public'
    /** @type {ObjectSummary[]} */
    let out = []
    if (type === 'table' || type === 'view') {
      const relkind = type === 'table' ? "('r','p','f')" : "('v','m')"
      const r = rowsToObjects(
        await c.query(
          `SELECT cl.relname AS name,
                  obj_description(cl.oid, 'pg_class') AS comment,
                  GREATEST(cl.reltuples::bigint, 0) AS rows_est
             FROM pg_class cl
             JOIN pg_namespace n ON n.oid = cl.relnamespace
            WHERE n.nspname = $1 AND cl.relkind IN ${relkind}
            ORDER BY cl.relname`,
          [ns],
        ),
      )
      out = r.map(x => ({ schema: ns, name: str(x.name), type, comment: str(x.comment) || undefined, rowsEstimate: num(x.rows_est) }))
    } else if (type === 'function' || type === 'procedure') {
      const prokind = type === 'procedure' ? 'p' : 'f'
      let r
      try {
        r = rowsToObjects(
          await c.query(
            `SELECT DISTINCT p.proname AS name, obj_description(p.oid, 'pg_proc') AS comment
               FROM pg_proc p
               JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = $1 AND p.prokind = $2
              ORDER BY p.proname`,
            [ns, prokind],
          ),
        )
      } catch {
        // Older PG/Kingbase without prokind
        r = type === 'function'
          ? rowsToObjects(
              await c.query(
                `SELECT DISTINCT p.proname AS name, obj_description(p.oid, 'pg_proc') AS comment
                   FROM pg_proc p
                   JOIN pg_namespace n ON n.oid = p.pronamespace
                  WHERE n.nspname = $1 ORDER BY p.proname`,
                [ns],
              ),
            )
          : []
      }
      out = r.map(x => ({ schema: ns, name: str(x.name), type, comment: str(x.comment) || undefined }))
    } else if (type === 'trigger') {
      const r = rowsToObjects(
        await c.query(
          `SELECT DISTINCT t.tgname AS name
             FROM pg_trigger t
             JOIN pg_class cl ON cl.oid = t.tgrelid
             JOIN pg_namespace n ON n.oid = cl.relnamespace
            WHERE n.nspname = $1 AND NOT t.tgisinternal
            ORDER BY t.tgname`,
          [ns],
        ),
      )
      out = r.map(x => ({ schema: ns, name: str(x.name), type }))
    } else if (type === 'sequence') {
      const r = rowsToObjects(
        await c.query(
          `SELECT cl.relname AS name
             FROM pg_class cl
             JOIN pg_namespace n ON n.oid = cl.relnamespace
            WHERE n.nspname = $1 AND cl.relkind = 'S'
            ORDER BY cl.relname`,
          [ns],
        ),
      )
      out = r.map(x => ({ schema: ns, name: str(x.name), type }))
    }
    return out
  },

  async readTable(c, { catalog, schema, name }) {
    const ns = schema || 'public'
    const [tbl] = rowsToObjects(
      await c.query(
        `SELECT cl.oid, obj_description(cl.oid, 'pg_class') AS comment, ts.spcname AS tablespace
           FROM pg_class cl
           JOIN pg_namespace n ON n.oid = cl.relnamespace
           LEFT JOIN pg_tablespace ts ON ts.oid = cl.reltablespace
          WHERE n.nspname = $1 AND cl.relname = $2`,
        [ns, name],
      ),
    )
    if (!tbl) throw new Error(`表不存在：${ns}.${name}`)
    const oid = tbl.oid

    const cols = rowsToObjects(
      await c.query(
        `SELECT a.attname AS name,
                a.attnum AS pos,
                pg_catalog.format_type(a.atttypid, a.atttypmod) AS ctype,
                NOT a.attnotnull AS nullable,
                pg_get_expr(ad.adbin, ad.adrelid) AS def,
                col_description(a.attrelid, a.attnum) AS comment,
                a.attidentity AS ident,
                a.attgenerated AS gen
           FROM pg_attribute a
           LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
          WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY a.attnum`,
        [oid],
      ),
    )

    const cons = rowsToObjects(
      await c.query(
        `SELECT co.conname AS name,
                co.contype AS ctype,
                pg_get_constraintdef(co.oid, true) AS def,
                (SELECT array_to_string(array_agg(att.attname ORDER BY u.ord), ',')
                   FROM unnest(co.conkey) WITH ORDINALITY AS u(attnum, ord)
                   JOIN pg_attribute att ON att.attrelid = co.conrelid AND att.attnum = u.attnum) AS cols,
                rn.nspname AS rschema,
                rc.relname AS rtable,
                (SELECT array_to_string(array_agg(ratt.attname ORDER BY u.ord), ',')
                   FROM unnest(co.confkey) WITH ORDINALITY AS u(attnum, ord)
                   JOIN pg_attribute ratt ON ratt.attrelid = co.confrelid AND ratt.attnum = u.attnum) AS rcols,
                co.confdeltype AS del,
                co.confupdtype AS upd
           FROM pg_constraint co
           LEFT JOIN pg_class rc ON rc.oid = co.confrelid
           LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace
          WHERE co.conrelid = $1::oid
          ORDER BY co.conname`,
        [oid],
      ),
    )

    const idx = rowsToObjects(
      await c.query(
        `SELECT ic.relname AS name,
                i.indisunique AS uniq,
                i.indisprimary AS is_pk,
                am.amname AS method,
                pg_get_indexdef(i.indexrelid) AS def,
                (SELECT array_to_string(array_agg(COALESCE(att.attname, pg_get_indexdef(i.indexrelid, u.ord::int, true)) ORDER BY u.ord), ',')
                   FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS u(attnum, ord)
                   LEFT JOIN pg_attribute att ON att.attrelid = i.indrelid AND att.attnum = u.attnum) AS cols
           FROM pg_index i
           JOIN pg_class ic ON ic.oid = i.indexrelid
           JOIN pg_am am ON am.oid = ic.relam
          WHERE i.indrelid = $1::oid
          ORDER BY ic.relname`,
        [oid],
      ),
    )

    /** @type {TableMeta} */
    const meta = {
      kind: 'kingbase',
      catalog,
      schema: ns,
      name,
      comment: str(tbl.comment) || undefined,
      columns: cols.map(x => {
        const def = x.def == null ? null : str(x.def)
        const identFlag = str(x.ident)
        const isSerial = !!def && /^nextval\(/i.test(def)
        const isIdentity = identFlag === 'a' || identFlag === 'd'
        const isGenerated = str(x.gen) === 's'
        return {
          name: str(x.name),
          ordinal: Number(x.pos),
          type: parseTypeString(normalisePgType(str(x.ctype))),
          nullable: x.nullable === true || x.nullable === 't',
          defaultExpr: isGenerated ? null : isSerial ? def : def,
          autoIncrement: isIdentity || isSerial,
          identity: isIdentity ? { start: 1, step: 1 } : isSerial ? { start: 1, step: 1 } : null,
          comment: str(x.comment) || undefined,
          generatedExpr: isGenerated ? def : null,
        }
      }),
      primaryKey: null,
      indexes: [],
      foreignKeys: [],
      checks: [],
      extra: {
        tablespace: tbl.tablespace ? str(tbl.tablespace) : null,
      },
    }

    const pkOrUniqueNames = new Set()
    for (const x of cons) {
      const ct = str(x.ctype)
      const cname = str(x.name)
      const colList = str(x.cols) ? str(x.cols).split(',') : []
      if (ct === 'p') {
        meta.primaryKey = { name: cname, columns: colList }
        pkOrUniqueNames.add(cname)
      } else if (ct === 'f') {
        meta.foreignKeys.push({
          name: cname,
          columns: colList,
          refSchema: str(x.rschema) || ns,
          refTable: str(x.rtable),
          refColumns: str(x.rcols) ? str(x.rcols).split(',') : [],
          onDelete: pgFkAction(str(x.del)),
          onUpdate: pgFkAction(str(x.upd)),
        })
      } else if (ct === 'c') {
        const expr = str(x.def).replace(/^CHECK\s*/i, '')
        meta.checks.push({ name: cname, expr })
      } else if (ct === 'u') {
        meta.indexes.push({ name: cname, columns: colList.map(col => ({ name: col })), unique: true, primary: false, method: 'btree' })
        pkOrUniqueNames.add(cname)
      }
    }

    for (const x of idx) {
      const iname = str(x.name)
      const isPk = x.is_pk === true || x.is_pk === 't'
      if (isPk || pkOrUniqueNames.has(iname)) continue
      const def = str(x.def)
      const colNames = str(x.cols) ? str(x.cols).split(',') : []
      meta.indexes.push({
        name: iname,
        columns: colNames.map(col => ({
          name: col,
          desc: new RegExp(`\\b${escapeReg(col)}\\b\\s+DESC`, 'i').test(def),
        })),
        unique: x.uniq === true || x.uniq === 't',
        primary: false,
        method: str(x.method) || undefined,
      })
    }

    return meta
  },

  async objectDdl(c, { catalog, schema, name, type }) {
    const ns = schema || 'public'
    if (type === 'table') {
      const meta = await this.readTable(c, { catalog, schema: ns, name })
      const { generateCreateTableSql } = await import('./ddl.mjs')
      return generateCreateTableSql(meta, 'kingbase').join(';\n') + ';'
    }
    if (type === 'view') {
      const def = await firstValue(
        c,
        'SELECT pg_get_viewdef(cl.oid, true) FROM pg_class cl JOIN pg_namespace n ON n.oid = cl.relnamespace WHERE n.nspname = $1 AND cl.relname = $2',
        [ns, name],
      )
      return `CREATE OR REPLACE VIEW ${this.quoteIdent(ns)}.${this.quoteIdent(name)} AS\n${str(def)}`
    }
    if (type === 'function' || type === 'procedure') {
      const def = await firstValue(
        c,
        'SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = $2 LIMIT 1',
        [ns, name],
      )
      return str(def)
    }
    if (type === 'trigger') {
      const def = await firstValue(
        c,
        'SELECT pg_get_triggerdef(t.oid, true) FROM pg_trigger t JOIN pg_class cl ON cl.oid = t.tgrelid JOIN pg_namespace n ON n.oid = cl.relnamespace WHERE n.nspname = $1 AND t.tgname = $2 LIMIT 1',
        [ns, name],
      )
      return str(def)
    }
    if (type === 'sequence') {
      const [s] = rowsToObjects(
        await c.query(
          'SELECT start_value, increment_by, min_value, max_value, cache_size, cycle FROM pg_sequences WHERE schemaname = $1 AND sequencename = $2',
          [ns, name],
        ),
      ).catch(() => [])
      if (!s) return `CREATE SEQUENCE ${this.quoteIdent(ns)}.${this.quoteIdent(name)};`
      return `CREATE SEQUENCE ${this.quoteIdent(ns)}.${this.quoteIdent(name)}\n  START WITH ${s.start_value}\n  INCREMENT BY ${s.increment_by}\n  MINVALUE ${s.min_value}\n  MAXVALUE ${s.max_value}\n  CACHE ${s.cache_size}${s.cycle === 't' || s.cycle === true ? '\n  CYCLE' : ''};`
    }
    return ''
  },
}

/** @param {string} raw */
function normalisePgType(raw) {
  const s = raw.trim().toLowerCase()
  if (s === 'character varying') return 'varchar'
  if (s.startsWith('character varying(')) return s.replace('character varying', 'varchar')
  if (s === 'integer') return 'int'
  if (s === 'double precision') return 'double precision'
  return raw
}

/** @param {string} code */
function pgFkAction(code) {
  return { a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' }[code] || 'NO ACTION'
}

/** @param {string} s */
function escapeReg(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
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
