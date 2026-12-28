// @ts-check
import { formatType } from './common.mjs'
import { qualifyTable, quoteIdent } from './index.mjs'
import { mapColumnType } from './typeMap.mjs'

/**
 * DDL generation, ALTER diff SQL generation, pagination, and literal formatting
 * across MySQL, 达梦 DM8, and 人大金仓 KingbaseES.
 *
 * @typedef {import('../../../src/core/types.ts').DbKind} DbKind
 * @typedef {import('../../../src/core/types.ts').TableMeta} TableMeta
 * @typedef {import('../../../src/core/types.ts').ColumnMeta} ColumnMeta
 * @typedef {import('../../../src/core/types.ts').IndexMeta} IndexMeta
 * @typedef {import('../../../src/core/types.ts').ForeignKeyMeta} ForeignKeyMeta
 * @typedef {import('../../../src/core/types.ts').ServerInfo} ServerInfo
 */

/** @param {string} s */
export function sqlStringLiteral(s) {
  return `'${String(s).replace(/'/g, "''")}'`
}

/**
 * Format a JS cell value as a SQL literal for target dialect `kind`.
 * @param {unknown} v
 * @param {DbKind} kind
 * @returns {string}
 */
export function formatLiteral(v, kind) {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'boolean') {
    if (kind === 'mysql' || kind === 'dm') return v ? '1' : '0'
    return v ? 'TRUE' : 'FALSE'
  }
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL'
  if (typeof v === 'bigint') return v.toString()
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
    const buf = Buffer.from(v)
    const hex = buf.toString('hex').toUpperCase()
    if (kind === 'mysql') return `X'${hex}'`
    if (kind === 'kingbase') return `'\\x${hex}'::bytea`
    if (kind === 'xugu') return `X'${hex}'`
    return `HEXTORAW('${hex}')`
  }
  if (v instanceof Date) {
    const p = (/** @type {number} */ n, w = 2) => String(n).padStart(w, '0')
    const s = `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())} ${p(v.getHours())}:${p(v.getMinutes())}:${p(v.getSeconds())}`
    return sqlStringLiteral(s)
  }
  const str = typeof v === 'object' ? JSON.stringify(v) : String(v)
  // Handle already-stringified hex previews only when exact
  if (kind === 'mysql') {
    return `'${str.replace(/\\/g, '\\\\').replace(/'/g, "''").replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\0/g, '\\0')}'`
  }
  return sqlStringLiteral(str)
}

/**
 * Build CREATE TABLE + secondary indexes + comments statements for `targetKind`.
 * Returns an array of standalone SQL statements (without trailing semicolons).
 *
 * @param {TableMeta} table
 * @param {DbKind} targetKind
 * @param {{
 *   targetSchema?: string,
 *   includeForeignKeys?: boolean,
 *   includeIndexes?: boolean,
 *   columnTypeOverrides?: Record<string, string>,
 *   dstInfo?: Partial<ServerInfo> | null,
 *   srcInfo?: Partial<ServerInfo> | null,
 * }} [opts]
 * @returns {string[]}
 */
export function generateCreateTableSql(table, targetKind, opts = {}) {
  const schema = opts.targetSchema ?? (targetKind === 'mysql' ? table.catalog || table.schema : table.schema || table.catalog)
  const fullName = qualifyTable(targetKind, schema, table.name)
  const includeFk = opts.includeForeignKeys ?? true
  const includeIdx = opts.includeIndexes ?? true
  const overrides = opts.columnTypeOverrides || {}
  /** @type {string[]} */
  const stmts = []
  /** @type {string[]} */
  const lines = []
  /** @type {string[]} */
  const postComments = []

  for (const col of table.columns) {
    lines.push('  ' + formatColumnDef(col, table.kind, targetKind, overrides[col.name], opts))
    if (col.comment && targetKind !== 'mysql') {
      postComments.push(
        `COMMENT ON COLUMN ${fullName}.${quoteIdent(targetKind, col.name)} IS ${sqlStringLiteral(col.comment)}`,
      )
    }
  }

  if (table.primaryKey && table.primaryKey.columns.length > 0) {
    const pkCols = table.primaryKey.columns.map(c => quoteIdent(targetKind, c)).join(', ')
    if (targetKind === 'mysql') {
      lines.push(`  PRIMARY KEY (${pkCols})`)
    } else {
      const pkName = table.primaryKey.name && table.primaryKey.name !== 'PRIMARY' ? table.primaryKey.name : `pk_${table.name}`
      lines.push(`  CONSTRAINT ${quoteIdent(targetKind, pkName)} PRIMARY KEY (${pkCols})`)
    }
  }

  // Unique / regular indexes
  /** @type {string[]} */
  const idxStmts = []
  if (includeIdx) {
    for (const idx of table.indexes) {
      if (idx.primary) continue
      const cols = idx.columns
        .map(c => {
          const base = quoteIdent(targetKind, c.name)
          const pref = targetKind === 'mysql' && c.prefixLength ? `(${c.prefixLength})` : ''
          const dir = c.desc ? ' DESC' : ''
          return `${base}${pref}${dir}`
        })
        .join(', ')
      if (targetKind === 'mysql') {
        if (idx.unique) lines.push(`  UNIQUE KEY ${quoteIdent(targetKind, idx.name)} (${cols})`)
        else if (idx.method === 'fulltext') lines.push(`  FULLTEXT KEY ${quoteIdent(targetKind, idx.name)} (${cols})`)
        else lines.push(`  KEY ${quoteIdent(targetKind, idx.name)} (${cols})`)
      } else {
        const uniq = idx.unique ? 'UNIQUE ' : ''
        const method = idx.method && idx.method !== 'btree' && idx.method !== 'normal' && targetKind === 'kingbase' ? ` USING ${idx.method}` : ''
        idxStmts.push(`CREATE ${uniq}INDEX ${quoteIdent(targetKind, idx.name)} ON ${fullName}${method} (${cols})`)
      }
    }
  }

  // Checks
  for (const ck of table.checks || []) {
    if (!ck.expr) continue
    const wrapped = /^\s*\(.*\)\s*$/.test(ck.expr) ? ck.expr : `(${ck.expr})`
    lines.push(`  CONSTRAINT ${quoteIdent(targetKind, ck.name)} CHECK ${wrapped}`)
  }

  // Foreign keys
  if (includeFk) {
    for (const fk of table.foreignKeys || []) {
      lines.push('  ' + formatForeignKeyClause(fk, targetKind, schema))
    }
  }

  let create = `CREATE TABLE ${fullName} (\n${lines.join(',\n')}\n)`
  if (targetKind === 'mysql') {
    const engine = table.extra?.engine || 'InnoDB'
    const collation = table.extra?.collation || 'utf8mb4_general_ci'
    const charset = String(collation).split('_')[0] || 'utf8mb4'
    create += ` ENGINE=${engine} DEFAULT CHARSET=${charset} COLLATE=${collation}`
    if (table.comment) create += ` COMMENT=${sqlStringLiteral(table.comment)}`
  }
  stmts.push(create)
  stmts.push(...idxStmts)

  if (table.comment && targetKind !== 'mysql') {
    stmts.push(`COMMENT ON TABLE ${fullName} IS ${sqlStringLiteral(table.comment)}`)
  }
  stmts.push(...postComments)
  return stmts
}

/**
 * Format a single column definition for CREATE / ALTER.
 * @param {ColumnMeta} col
 * @param {DbKind} srcKind
 * @param {DbKind} targetKind
 * @param {string | undefined} typeOverride
 * @param {{ dstInfo?: Partial<ServerInfo> | null, srcInfo?: Partial<ServerInfo> | null }} [ctx]
 */
export function formatColumnDef(col, srcKind, targetKind, typeOverride, ctx = {}) {
  const mappedSql = typeOverride || (srcKind === targetKind ? formatType(col.type) : mapColumnType(col.type, srcKind, targetKind, ctx).sql)
  const parts = [quoteIdent(targetKind, col.name), mappedSql]

  if (col.autoIncrement) {
    const start = col.identity?.start ?? 1
    const step = col.identity?.step ?? 1
    if (targetKind === 'mysql') {
      parts.push(col.nullable ? 'NULL' : 'NOT NULL')
      parts.push('AUTO_INCREMENT')
    } else if (targetKind === 'dm' || targetKind === 'xugu') {
      parts.push(`IDENTITY(${start}, ${step})`)
      parts.push('NOT NULL')
    } else {
      parts.push(`GENERATED BY DEFAULT AS IDENTITY (START WITH ${start} INCREMENT BY ${step})`)
      parts.push('NOT NULL')
    }
  } else {
    const def = normalizeDefaultForTarget(col.defaultExpr, srcKind, targetKind)
    if (def !== null) parts.push(`DEFAULT ${def}`)
    parts.push(col.nullable ? 'NULL' : 'NOT NULL')
  }

  if (targetKind === 'mysql' && col.comment) {
    parts.push(`COMMENT ${sqlStringLiteral(col.comment)}`)
  }
  return parts.join(' ')
}

/**
 * @param {string | null} expr @param {DbKind} srcKind @param {DbKind} targetKind
 * @returns {string | null}
 */
function normalizeDefaultForTarget(expr, srcKind, targetKind) {
  if (expr === null || expr === undefined || expr === '') return null
  const t = String(expr).trim()
  if (srcKind === targetKind) {
    // Strip serial nextval() when generating fresh Kingbase IDENTITY column
    if (targetKind === 'kingbase' && /^nextval\(/i.test(t)) return null
    return t
  }
  if (/^nextval\(/i.test(t)) return null
  if (/^current_timestamp/i.test(t) || /^now\(\)/i.test(t)) return 'CURRENT_TIMESTAMP'
  if (/^sysdate$/i.test(t)) return targetKind === 'mysql' ? 'CURRENT_TIMESTAMP' : 'SYSDATE'
  if (/^null$/i.test(t)) return 'NULL'
  return t
}

/**
 * @param {ForeignKeyMeta} fk @param {DbKind} targetKind @param {string | undefined} defaultRefSchema
 */
export function formatForeignKeyClause(fk, targetKind, defaultRefSchema) {
  const cols = fk.columns.map(c => quoteIdent(targetKind, c)).join(', ')
  const refCols = fk.refColumns.map(c => quoteIdent(targetKind, c)).join(', ')
  const refSchema = targetKind === 'mysql' ? (fk.refSchema && fk.refSchema === defaultRefSchema ? undefined : fk.refSchema) : fk.refSchema || defaultRefSchema
  const refTbl = qualifyTable(targetKind, refSchema, fk.refTable)
  let clause = `CONSTRAINT ${quoteIdent(targetKind, fk.name)} FOREIGN KEY (${cols}) REFERENCES ${refTbl} (${refCols})`
  if (fk.onDelete && fk.onDelete !== 'NO ACTION' && fk.onDelete !== 'RESTRICT') clause += ` ON DELETE ${fk.onDelete}`
  if (targetKind === 'mysql' && fk.onUpdate && fk.onUpdate !== 'NO ACTION' && fk.onUpdate !== 'RESTRICT') clause += ` ON UPDATE ${fk.onUpdate}`
  return clause
}

/**
 * Generate ALTER TABLE statements to transform `from` into `to` (both assumed targeting `targetKind`).
 * @param {TableMeta} from
 * @param {TableMeta} to
 * @param {DbKind} targetKind
 * @param {{ targetSchema?: string }} [opts]
 * @returns {string[]}
 */
export function generateAlterTableSql(from, to, targetKind, opts = {}) {
  const schema = opts.targetSchema ?? (targetKind === 'mysql' ? to.catalog || from.catalog || to.schema : to.schema || from.schema || to.catalog)
  const tbl = qualifyTable(targetKind, schema, from.name)
  /** @type {string[]} */
  const stmts = []

  // Table rename
  if (from.name !== to.name) {
    if (targetKind === 'mysql') stmts.push(`RENAME TABLE ${tbl} TO ${qualifyTable(targetKind, schema, to.name)}`)
    else stmts.push(`ALTER TABLE ${tbl} RENAME TO ${quoteIdent(targetKind, to.name)}`)
  }
  const activeTbl = qualifyTable(targetKind, schema, to.name)

  // Drop removed foreign keys first so column changes aren't blocked.
  const toFkMap = new Map(to.foreignKeys.map(f => [f.name, f]))
  for (const fk of from.foreignKeys) {
    const next = toFkMap.get(fk.name)
    if (!next || !sameFk(fk, next)) {
      stmts.push(
        targetKind === 'mysql'
          ? `ALTER TABLE ${activeTbl} DROP FOREIGN KEY ${quoteIdent(targetKind, fk.name)}`
          : `ALTER TABLE ${activeTbl} DROP CONSTRAINT ${quoteIdent(targetKind, fk.name)}`,
      )
    }
  }

  // Drop removed / modified indexes
  const toIdxMap = new Map(to.indexes.map(i => [i.name, i]))
  for (const idx of from.indexes) {
    const next = toIdxMap.get(idx.name)
    if (!next || !sameIndex(idx, next)) {
      if (targetKind === 'mysql') stmts.push(`ALTER TABLE ${activeTbl} DROP INDEX ${quoteIdent(targetKind, idx.name)}`)
      else if (idx.unique) stmts.push(`DROP INDEX ${qualifyTable(targetKind, schema, idx.name)}`)
      else stmts.push(`DROP INDEX ${qualifyTable(targetKind, schema, idx.name)}`)
    }
  }

  // Columns diff
  const fromCols = new Map(from.columns.map(c => [c.name, c]))
  const toCols = new Map(to.columns.map(c => [c.name, c]))

  for (const oldCol of from.columns) {
    if (!toCols.has(oldCol.name)) {
      stmts.push(`ALTER TABLE ${activeTbl} DROP COLUMN ${quoteIdent(targetKind, oldCol.name)}`)
    }
  }
  for (const newCol of to.columns) {
    const oldCol = fromCols.get(newCol.name)
    if (!oldCol) {
      stmts.push(`ALTER TABLE ${activeTbl} ADD ${targetKind === 'mysql' ? 'COLUMN ' : ''}${formatColumnDef(newCol, to.kind, targetKind)}`)
      if (newCol.comment && targetKind !== 'mysql') {
        stmts.push(`COMMENT ON COLUMN ${activeTbl}.${quoteIdent(targetKind, newCol.name)} IS ${sqlStringLiteral(newCol.comment)}`)
      }
      continue
    }
    const typeChanged = formatType(oldCol.type).toLowerCase() !== formatType(newCol.type).toLowerCase()
    const nullChanged = oldCol.nullable !== newCol.nullable
    const defChanged = (oldCol.defaultExpr ?? null) !== (newCol.defaultExpr ?? null)
    const aiChanged = !!oldCol.autoIncrement !== !!newCol.autoIncrement
    const cmtChanged = (oldCol.comment || '') !== (newCol.comment || '')

    if (typeChanged || nullChanged || defChanged || aiChanged || (cmtChanged && targetKind === 'mysql')) {
      if (targetKind === 'mysql') {
        stmts.push(`ALTER TABLE ${activeTbl} MODIFY COLUMN ${formatColumnDef(newCol, to.kind, targetKind)}`)
      } else if (targetKind === 'dm' || targetKind === 'xugu') {
        stmts.push(`ALTER TABLE ${activeTbl} MODIFY ${formatColumnDef(newCol, to.kind, targetKind)}`)
      } else {
        const colQ = quoteIdent(targetKind, newCol.name)
        if (typeChanged) stmts.push(`ALTER TABLE ${activeTbl} ALTER COLUMN ${colQ} TYPE ${formatType(newCol.type)}`)
        if (nullChanged) stmts.push(`ALTER TABLE ${activeTbl} ALTER COLUMN ${colQ} ${newCol.nullable ? 'DROP' : 'SET'} NOT NULL`)
        if (defChanged) {
          stmts.push(
            newCol.defaultExpr
              ? `ALTER TABLE ${activeTbl} ALTER COLUMN ${colQ} SET DEFAULT ${newCol.defaultExpr}`
              : `ALTER TABLE ${activeTbl} ALTER COLUMN ${colQ} DROP DEFAULT`,
          )
        }
      }
    }
    if (cmtChanged && targetKind !== 'mysql') {
      stmts.push(`COMMENT ON COLUMN ${activeTbl}.${quoteIdent(targetKind, newCol.name)} IS ${sqlStringLiteral(newCol.comment || '')}`)
    }
  }

  // Primary key diff
  const oldPk = (from.primaryKey?.columns || []).join(',')
  const newPk = (to.primaryKey?.columns || []).join(',')
  if (oldPk !== newPk) {
    if (oldPk) {
      stmts.push(
        targetKind === 'mysql'
          ? `ALTER TABLE ${activeTbl} DROP PRIMARY KEY`
          : `ALTER TABLE ${activeTbl} DROP CONSTRAINT ${quoteIdent(targetKind, from.primaryKey?.name || `pk_${from.name}`)}`,
      )
    }
    if (newPk) {
      const pkCols = (to.primaryKey?.columns || []).map(c => quoteIdent(targetKind, c)).join(', ')
      stmts.push(
        targetKind === 'mysql'
          ? `ALTER TABLE ${activeTbl} ADD PRIMARY KEY (${pkCols})`
          : `ALTER TABLE ${activeTbl} ADD CONSTRAINT ${quoteIdent(targetKind, to.primaryKey?.name || `pk_${to.name}`)} PRIMARY KEY (${pkCols})`,
      )
    }
  }

  // Add new / recreated indexes
  const fromIdxMap = new Map(from.indexes.map(i => [i.name, i]))
  for (const idx of to.indexes) {
    const prev = fromIdxMap.get(idx.name)
    if (!prev || !sameIndex(prev, idx)) {
      const cols = idx.columns
        .map(c => `${quoteIdent(targetKind, c.name)}${targetKind === 'mysql' && c.prefixLength ? `(${c.prefixLength})` : ''}${c.desc ? ' DESC' : ''}`)
        .join(', ')
      if (targetKind === 'mysql') {
        const kw = idx.unique ? 'UNIQUE INDEX' : idx.method === 'fulltext' ? 'FULLTEXT INDEX' : 'INDEX'
        stmts.push(`ALTER TABLE ${activeTbl} ADD ${kw} ${quoteIdent(targetKind, idx.name)} (${cols})`)
      } else {
        stmts.push(`CREATE ${idx.unique ? 'UNIQUE ' : ''}INDEX ${quoteIdent(targetKind, idx.name)} ON ${activeTbl} (${cols})`)
      }
    }
  }

  // Add new / recreated foreign keys
  const fromFkMap = new Map(from.foreignKeys.map(f => [f.name, f]))
  for (const fk of to.foreignKeys) {
    const prev = fromFkMap.get(fk.name)
    if (!prev || !sameFk(prev, fk)) {
      stmts.push(`ALTER TABLE ${activeTbl} ADD ${formatForeignKeyClause(fk, targetKind, schema)}`)
    }
  }

  // Table comment diff
  if ((from.comment || '') !== (to.comment || '')) {
    if (targetKind === 'mysql') stmts.push(`ALTER TABLE ${activeTbl} COMMENT=${sqlStringLiteral(to.comment || '')}`)
    else stmts.push(`COMMENT ON TABLE ${activeTbl} IS ${sqlStringLiteral(to.comment || '')}`)
  }

  return stmts
}

/** @param {IndexMeta} a @param {IndexMeta} b */
function sameIndex(a, b) {
  return (
    !!a.unique === !!b.unique &&
    (a.method || '') === (b.method || '') &&
    a.columns.length === b.columns.length &&
    a.columns.every((c, i) => c.name === b.columns[i].name && !!c.desc === !!b.columns[i].desc && (c.prefixLength ?? null) === (b.columns[i].prefixLength ?? null))
  )
}

/** @param {ForeignKeyMeta} a @param {ForeignKeyMeta} b */
function sameFk(a, b) {
  return (
    a.refTable === b.refTable &&
    a.columns.join(',') === b.columns.join(',') &&
    a.refColumns.join(',') === b.refColumns.join(',') &&
    (a.onDelete || '') === (b.onDelete || '') &&
    (a.onUpdate || '') === (b.onUpdate || '')
  )
}

/**
 * Wrap a SELECT statement with pagination for `kind`.
 * @param {string} sql
 * @param {DbKind} kind
 * @param {number} offset
 * @param {number} limit
 */
export function pageSql(sql, kind, offset, limit) {
  const clean = sql.replace(/;\s*$/, '')
  const off = Math.max(0, Math.floor(offset))
  const lim = Math.max(1, Math.floor(limit))
  if (kind === 'dm') return `${clean} OFFSET ${off} ROWS FETCH NEXT ${lim} ROWS ONLY`
  return `${clean} LIMIT ${lim} OFFSET ${off}`
}

/**
 * Generate CREATE DATABASE / SCHEMA SQL.
 * @param {DbKind} kind
 * @param {{ name: string, level: 'catalog' | 'schema', charset?: string, collation?: string, compatMode?: string }} opts
 */
export function createNamespaceSql(kind, opts) {
  const q = quoteIdent(kind, opts.name)
  if (kind === 'mysql') {
    const cs = opts.charset || 'utf8mb4'
    const coll = opts.collation || (cs === 'utf8mb4' ? 'utf8mb4_general_ci' : `${cs}_general_ci`)
    return `CREATE DATABASE ${q} CHARACTER SET ${cs} COLLATE ${coll}`
  }
  if (kind === 'dm') {
    return `CREATE SCHEMA ${q}`
  }
  if (kind === 'xugu') {
    return opts.level === 'catalog' ? `CREATE DATABASE ${q} CHAR_SET 'UTF8'` : `CREATE SCHEMA ${q}`
  }
  if (opts.level === 'catalog') {
    return `CREATE DATABASE ${q} ENCODING 'UTF8'`
  }
  return `CREATE SCHEMA ${q}`
}

/**
 * Generate DROP statement for any managed object.
 * @param {DbKind} kind
 * @param {{ schema?: string, name: string, type: 'catalog' | 'schema' | 'table' | 'view' | 'function' | 'procedure' | 'trigger' | 'sequence' }} target
 */
export function dropObjectSql(kind, target) {
  if (target.type === 'catalog') return `DROP DATABASE ${quoteIdent(kind, target.name)}`
  if (target.type === 'schema') {
    return kind === 'mysql' ? `DROP DATABASE ${quoteIdent(kind, target.name)}` : `DROP SCHEMA ${quoteIdent(kind, target.name)}`
  }
  const full = qualifyTable(kind, target.schema, target.name)
  const kw = { table: 'TABLE', view: 'VIEW', function: 'FUNCTION', procedure: 'PROCEDURE', trigger: 'TRIGGER', sequence: 'SEQUENCE' }[target.type]
  return `DROP ${kw} ${full}`
}
