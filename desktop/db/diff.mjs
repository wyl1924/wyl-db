// @ts-check
import { formatType } from './dialects/common.mjs'
import { generateAlterTableSql, generateCreateTableSql, dropObjectSql, formatForeignKeyClause } from './dialects/ddl.mjs'
import { qualifyTable, quoteIdent } from './dialects/index.mjs'
import { canonicalTypeSignature, mapColumnType } from './dialects/typeMap.mjs'

/**
 * Schema comparison engine (D13) and dependency-ordered sync script generator (D14).
 * Supports comparing any two schemas — same-kind or cross-kind (MySQL ↔ DM8 ↔ KingbaseES).
 *
 * @typedef {import('../../src/core/types.ts').DbKind} DbKind
 * @typedef {import('../../src/core/types.ts').ObjectType} ObjectType
 * @typedef {import('../../src/core/types.ts').TableMeta} TableMeta
 * @typedef {import('../../src/core/types.ts').ColumnMeta} ColumnMeta
 * @typedef {import('../../src/core/types.ts').ServerInfo} ServerInfo
 * @typedef {import('./dialects/index.mjs').Dialect} Dialect
 * @typedef {import('./drivers/index.mjs').DriverConnection} DriverConnection
 *
 * @typedef {'added' | 'removed' | 'modified' | 'equal'} DiffStatus
 *
 * @typedef {Object} DiffDetailItem
 * @property {'column' | 'pk' | 'index' | 'fk' | 'check' | 'comment' | 'definition'} section
 * @property {string} name
 * @property {DiffStatus} status
 * @property {string} summary
 *
 * @typedef {Object} DiffObjectResult
 * @property {string} key
 * @property {ObjectType} type
 * @property {string} name
 * @property {DiffStatus} status
 * @property {string} srcDdl
 * @property {string} dstDdl
 * @property {DiffDetailItem[]} details
 * @property {string[]} warnings
 * @property {TableMeta | null} [srcTable]
 * @property {TableMeta | null} [dstTable]
 */

/**
 * Normalise an object name for matching across case-folding engines (e.g. DM uppercase vs MySQL lowercase).
 * @param {string} name @param {boolean} ignoreCase
 */
function matchKey(name, ignoreCase) {
  return ignoreCase ? name.toLowerCase() : name
}

/**
 * Compare two databases/schemas completely and produce per-object diffs plus DDL previews.
 *
 * @param {{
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
 *   types?: ObjectType[],
 *   ignoreCase?: boolean,
 *   ignoreComments?: boolean,
 *   onProgress?: (msg: string) => void,
 * }} opts
 */
export async function compareSchemas(opts) {
  const types = opts.types || ['table', 'view', 'sequence', 'function', 'procedure', 'trigger']
  const ignoreCase = opts.ignoreCase ?? (opts.srcDialect.kind !== opts.dstDialect.kind)
  const ignoreComments = opts.ignoreComments ?? false
  const srcNs = opts.srcDialect.kind === 'mysql' ? opts.srcCatalog : opts.srcSchema
  const dstNs = opts.dstDialect.kind === 'mysql' ? opts.dstCatalog : opts.dstSchema

  /** @type {DiffObjectResult[]} */
  const items = []

  for (const type of types) {
    opts.onProgress?.(`正在读取 ${type} 对象列表…`)
    const [srcList, dstList] = await Promise.all([
      opts.srcDialect.listObjects(opts.srcConn, { catalog: opts.srcCatalog, schema: opts.srcSchema, type }).catch(() => []),
      opts.dstDialect.listObjects(opts.dstConn, { catalog: opts.dstCatalog, schema: opts.dstSchema, type }).catch(() => []),
    ])

    const srcMap = new Map(srcList.map(o => [matchKey(o.name, ignoreCase), o]))
    const dstMap = new Map(dstList.map(o => [matchKey(o.name, ignoreCase), o]))
    const allKeys = [...new Set([...srcMap.keys(), ...dstMap.keys()])].sort()

    for (const k of allKeys) {
      const s = srcMap.get(k)
      const d = dstMap.get(k)
      const displayName = s?.name || d?.name || k
      const key = `${type}:${displayName}`

      if (type === 'table') {
        opts.onProgress?.(`正在比较表 ${displayName}…`)
        const srcTbl = s
          ? await opts.srcDialect.readTable(opts.srcConn, { catalog: opts.srcCatalog, schema: opts.srcSchema, name: s.name })
          : null
        const dstTbl = d
          ? await opts.dstDialect.readTable(opts.dstConn, { catalog: opts.dstCatalog, schema: opts.dstSchema, name: d.name })
          : null

        const srcDdl = srcTbl
          ? generateCreateTableSql(srcTbl, opts.dstDialect.kind, { targetSchema: dstNs, dstInfo: opts.dstInfo, srcInfo: opts.srcInfo }).join(';\n') + ';'
          : ''
        const dstDdl = dstTbl
          ? generateCreateTableSql(dstTbl, opts.dstDialect.kind, { targetSchema: dstNs }).join(';\n') + ';'
          : ''

        if (srcTbl && !dstTbl) {
          const warnings = collectTypeWarnings(srcTbl, opts.dstDialect.kind, opts.dstInfo)
          items.push({ key, type, name: displayName, status: 'added', srcDdl, dstDdl: '', details: [], warnings, srcTable: srcTbl, dstTable: null })
        } else if (!srcTbl && dstTbl) {
          items.push({ key, type, name: displayName, status: 'removed', srcDdl: '', dstDdl, details: [], warnings: [], srcTable: null, dstTable: dstTbl })
        } else if (srcTbl && dstTbl) {
          const { details, warnings } = diffTables(srcTbl, dstTbl, opts.dstDialect.kind, { ignoreCase, ignoreComments, dstInfo: opts.dstInfo, srcInfo: opts.srcInfo })
          items.push({
            key,
            type,
            name: displayName,
            status: details.length ? 'modified' : 'equal',
            srcDdl,
            dstDdl,
            details,
            warnings,
            srcTable: srcTbl,
            dstTable: dstTbl,
          })
        }
      } else {
        const srcDdl = s
          ? await opts.srcDialect.objectDdl(opts.srcConn, { catalog: opts.srcCatalog, schema: opts.srcSchema, name: s.name, type }).catch(err => `-- 无法读取源定义: ${err.message}`)
          : ''
        const dstDdl = d
          ? await opts.dstDialect.objectDdl(opts.dstConn, { catalog: opts.dstCatalog, schema: opts.dstSchema, name: d.name, type }).catch(err => `-- 无法读取目标定义: ${err.message}`)
          : ''
        const warnings =
          opts.srcDialect.kind !== opts.dstDialect.kind && (type === 'function' || type === 'procedure' || type === 'trigger')
            ? ['跨数据库程序对象语法差异较大，同步时仅导出源定义供人工改写']
            : []

        if (s && !d) {
          items.push({ key, type, name: displayName, status: 'added', srcDdl, dstDdl: '', details: [], warnings })
        } else if (!s && d) {
          items.push({ key, type, name: displayName, status: 'removed', srcDdl: '', dstDdl, details: [], warnings })
        } else {
          const same = normalizeDdlForCompare(srcDdl) === normalizeDdlForCompare(dstDdl)
          items.push({
            key,
            type,
            name: displayName,
            status: same ? 'equal' : 'modified',
            srcDdl,
            dstDdl,
            details: same ? [] : [{ section: 'definition', name: displayName, status: 'modified', summary: '对象定义文本存在差异' }],
            warnings,
          })
        }
      }
    }
  }

  const summary = {
    total: items.length,
    added: items.filter(i => i.status === 'added').length,
    removed: items.filter(i => i.status === 'removed').length,
    modified: items.filter(i => i.status === 'modified').length,
    equal: items.filter(i => i.status === 'equal').length,
    crossDialect: opts.srcDialect.kind !== opts.dstDialect.kind,
    srcLabel: `${opts.srcDialect.kind}:${srcNs || ''}`,
    dstLabel: `${opts.dstDialect.kind}:${dstNs || ''}`,
  }
  return { summary, items }
}

/**
 * Pure table-to-table metadata diff (exported for unit tests).
 * @param {TableMeta} src
 * @param {TableMeta} dst
 * @param {DbKind} dstKind
 * @param {{ ignoreCase?: boolean, ignoreComments?: boolean, dstInfo?: Partial<ServerInfo> | null, srcInfo?: Partial<ServerInfo> | null }} [opts]
 */
export function diffTables(src, dst, dstKind, opts = {}) {
  const ignoreCase = opts.ignoreCase ?? (src.kind !== dstKind)
  const ignoreComments = opts.ignoreComments ?? false
  const cross = src.kind !== dstKind
  /** @type {DiffDetailItem[]} */
  const details = []
  /** @type {string[]} */
  const warnings = []

  const norm = (/** @type {string} */ n) => matchKey(n, ignoreCase)
  const srcCols = new Map(src.columns.map(c => [norm(c.name), c]))
  const dstCols = new Map(dst.columns.map(c => [norm(c.name), c]))

  for (const sc of src.columns) {
    const dc = dstCols.get(norm(sc.name))
    const mapped = mapColumnType(sc.type, src.kind, dstKind, opts)
    if (mapped.warnings.length) warnings.push(...mapped.warnings.map(w => `${sc.name}: ${w}`))
    if (!dc) {
      details.push({ section: 'column', name: sc.name, status: 'added', summary: `新增列 ${mapped.sql} ${sc.nullable ? 'NULL' : 'NOT NULL'}` })
      continue
    }
    const typeEq = cross
      ? canonicalTypeSignature(sc.type, src.kind) === canonicalTypeSignature(dc.type, dstKind)
      : formatType(sc.type).toLowerCase() === formatType(dc.type).toLowerCase()
    const diffs = []
    if (!typeEq) diffs.push(`类型 ${formatType(dc.type)} → ${mapped.sql}`)
    if (sc.nullable !== dc.nullable) diffs.push(`可空 ${dc.nullable ? 'YES' : 'NO'} → ${sc.nullable ? 'YES' : 'NO'}`)
    if (!!sc.autoIncrement !== !!dc.autoIncrement) diffs.push(`自增 ${dc.autoIncrement ? '是' : '否'} → ${sc.autoIncrement ? '是' : '否'}`)
    if (!ignoreCase ? (sc.defaultExpr || '') !== (dc.defaultExpr || '') : normalizeDefault(sc.defaultExpr) !== normalizeDefault(dc.defaultExpr)) {
      if (normalizeDefault(sc.defaultExpr) !== normalizeDefault(dc.defaultExpr)) {
        diffs.push(`默认值 ${dc.defaultExpr ?? '无'} → ${sc.defaultExpr ?? '无'}`)
      }
    }
    if (!ignoreComments && (sc.comment || '') !== (dc.comment || '')) {
      diffs.push(`注释 "${dc.comment || ''}" → "${sc.comment || ''}"`)
    }
    if (diffs.length) {
      details.push({ section: 'column', name: sc.name, status: 'modified', summary: diffs.join('；') })
    }
  }
  for (const dc of dst.columns) {
    if (!srcCols.has(norm(dc.name))) {
      details.push({ section: 'column', name: dc.name, status: 'removed', summary: `目标多出列 ${formatType(dc.type)}` })
    }
  }

  // Primary key
  const spk = (src.primaryKey?.columns || []).map(norm).join(',')
  const dpk = (dst.primaryKey?.columns || []).map(norm).join(',')
  if (spk !== dpk) {
    details.push({
      section: 'pk',
      name: 'PRIMARY KEY',
      status: !dpk ? 'added' : !spk ? 'removed' : 'modified',
      summary: `(${dst.primaryKey?.columns.join(', ') || '无'}) → (${src.primaryKey?.columns.join(', ') || '无'})`,
    })
  }

  // Indexes
  const srcIdx = new Map(src.indexes.map(i => [norm(i.name), i]))
  const dstIdx = new Map(dst.indexes.map(i => [norm(i.name), i]))
  for (const si of src.indexes) {
    const di = dstIdx.get(norm(si.name))
    const sig = (/** @type {typeof si} */ x) => `${x.unique ? 'U' : 'N'}:${x.columns.map(c => `${norm(c.name)}${c.desc ? 'D' : ''}`).join(',')}`
    if (!di) details.push({ section: 'index', name: si.name, status: 'added', summary: `新增${si.unique ? '唯一' : ''}索引 (${si.columns.map(c => c.name).join(', ')})` })
    else if (sig(si) !== sig(di)) details.push({ section: 'index', name: si.name, status: 'modified', summary: `索引定义变更 (${di.columns.map(c => c.name).join(', ')}) → (${si.columns.map(c => c.name).join(', ')})` })
  }
  for (const di of dst.indexes) {
    if (!srcIdx.has(norm(di.name))) details.push({ section: 'index', name: di.name, status: 'removed', summary: `目标多出索引 (${di.columns.map(c => c.name).join(', ')})` })
  }

  // Foreign keys
  const srcFk = new Map(src.foreignKeys.map(f => [norm(f.name), f]))
  const dstFk = new Map(dst.foreignKeys.map(f => [norm(f.name), f]))
  for (const sf of src.foreignKeys) {
    const df = dstFk.get(norm(sf.name))
    const sig = (/** @type {typeof sf} */ x) => `${x.columns.map(norm).join(',')}->${norm(x.refTable)}(${x.refColumns.map(norm).join(',')})`
    if (!df) details.push({ section: 'fk', name: sf.name, status: 'added', summary: `新增外键 ${sig(sf)}` })
    else if (sig(sf) !== sig(df)) details.push({ section: 'fk', name: sf.name, status: 'modified', summary: `外键变更 ${sig(df)} → ${sig(sf)}` })
  }
  for (const df of dst.foreignKeys) {
    if (!srcFk.has(norm(df.name))) details.push({ section: 'fk', name: df.name, status: 'removed', summary: `目标多出外键 ${df.refTable}` })
  }

  // Checks
  const srcCk = new Map((src.checks || []).map(c => [norm(c.name), c]))
  const dstCk = new Map((dst.checks || []).map(c => [norm(c.name), c]))
  for (const sc of src.checks || []) {
    const dc = dstCk.get(norm(sc.name))
    if (!dc) details.push({ section: 'check', name: sc.name, status: 'added', summary: `新增约束 CHECK ${sc.expr}` })
    else if (normalizeDdlForCompare(sc.expr) !== normalizeDdlForCompare(dc.expr)) details.push({ section: 'check', name: sc.name, status: 'modified', summary: `约束变更 ${dc.expr} → ${sc.expr}` })
  }
  for (const dc of dst.checks || []) {
    if (!srcCk.has(norm(dc.name))) details.push({ section: 'check', name: dc.name, status: 'removed', summary: `目标多出约束 CHECK ${dc.expr}` })
  }

  // Table comment
  if (!ignoreComments && (src.comment || '') !== (dst.comment || '')) {
    details.push({ section: 'comment', name: 'COMMENT', status: 'modified', summary: `表注释 "${dst.comment || ''}" → "${src.comment || ''}"` })
  }

  return { details, warnings: [...new Set(warnings)] }
}

/**
 * Generate dependency-ordered sync SQL script (D14):
 *  1. Drop foreign keys on tables being removed or modified (if FK changed)
 *  2. Drop removed tables / views / routines / sequences
 *  3. Create added sequences
 *  4. Create added tables (WITHOUT foreign keys yet — avoids circular FK failures)
 *  5. Alter modified tables
 *  6. Add foreign keys for added tables
 *  7. Create / replace added or modified views (and comment-wrapped routines when cross-dialect)
 *
 * @param {DiffObjectResult[]} items
 * @param {string[]} selectedKeys
 * @param {{ dstKind: DbKind, dstSchema?: string, crossDialect: boolean, dstInfo?: Partial<ServerInfo> | null, srcInfo?: Partial<ServerInfo> | null }} opts
 * @returns {{ statements: string[], script: string, warnings: string[] }}
 */
export function buildSyncScript(items, selectedKeys, opts) {
  const chosen = new Set(selectedKeys)
  const active = items.filter(i => chosen.has(i.key) && i.status !== 'equal')
  const { dstKind, dstSchema, crossDialect } = opts
  /** @type {string[]} */
  const dropFks = []
  /** @type {string[]} */
  const drops = []
  /** @type {string[]} */
  const createTables = []
  /** @type {string[]} */
  const alterTables = []
  /** @type {string[]} */
  const addFks = []
  /** @type {string[]} */
  const others = []
  /** @type {string[]} */
  const warnings = []

  // Topologically order tables to drop (children first) and create (parents first)
  const addedTables = topologicalTables(active.filter(i => i.type === 'table' && i.status === 'added').map(i => /** @type {TableMeta} */ (i.srcTable)))
  const removedTables = topologicalTables(active.filter(i => i.type === 'table' && i.status === 'removed').map(i => /** @type {TableMeta} */ (i.dstTable))).reverse()

  for (const t of removedTables) {
    for (const fk of t.foreignKeys || []) {
      const full = qualifyTable(dstKind, dstSchema, t.name)
      dropFks.push(
        dstKind === 'mysql'
          ? `ALTER TABLE ${full} DROP FOREIGN KEY ${quoteIdent(dstKind, fk.name)}`
          : `ALTER TABLE ${full} DROP CONSTRAINT ${quoteIdent(dstKind, fk.name)}`,
      )
    }
    drops.push(dropObjectSql(dstKind, { schema: dstSchema, name: t.name, type: 'table' }))
  }

  for (const t of addedTables) {
    createTables.push(
      ...generateCreateTableSql(t, dstKind, { targetSchema: dstSchema, includeForeignKeys: false, dstInfo: opts.dstInfo, srcInfo: opts.srcInfo }),
    )
    for (const fk of t.foreignKeys || []) {
      addFks.push(`ALTER TABLE ${qualifyTable(dstKind, dstSchema, t.name)} ADD ${formatForeignKeyClause(fk, dstKind, dstSchema)}`)
    }
  }

  for (const item of active) {
    if (item.type === 'table' && item.status === 'modified' && item.srcTable && item.dstTable) {
      // Map source table columns to target dialect before generating ALTER statements
      const targetShape = crossDialect ? remapTableForTarget(item.srcTable, dstKind, opts) : { ...item.srcTable, name: item.dstTable.name }
      alterTables.push(...generateAlterTableSql(item.dstTable, targetShape, dstKind, { targetSchema: dstSchema }))
    } else if (item.type !== 'table') {
      if (item.status === 'removed') {
        drops.push(dropObjectSql(dstKind, { schema: dstSchema, name: item.name, type: item.type }))
      } else if (crossDialect && (item.type === 'function' || item.type === 'procedure' || item.type === 'trigger')) {
        warnings.push(`${item.type} ${item.name} 跨数据库语法不同，已作为注释写入脚本，请人工改写后执行`)
        others.push(`/* [需人工改写] ${item.type} ${item.name}\n${item.srcDdl}\n*/`)
      } else if (item.srcDdl) {
        if (item.status === 'modified' && item.type !== 'view') {
          drops.push(dropObjectSql(dstKind, { schema: dstSchema, name: item.name, type: item.type }))
        }
        others.push(item.srcDdl.replace(/;\s*$/, ''))
      }
    }
  }

  const statements = [...dropFks, ...drops, ...createTables, ...alterTables, ...addFks, ...others]
  const script = statements.map(s => (s.startsWith('/*') ? s : `${s};`)).join('\n\n')
  return { statements, script, warnings }
}

/**
 * Topological sort of tables by foreign-key dependency (parents first). Cycles are appended safely.
 * @param {TableMeta[]} tables
 * @returns {TableMeta[]}
 */
export function topologicalTables(tables) {
  const byName = new Map(tables.map(t => [t.name.toLowerCase(), t]))
  /** @type {Set<string>} */
  const visited = new Set()
  /** @type {Set<string>} */
  const visiting = new Set()
  /** @type {TableMeta[]} */
  const out = []

  const visit = (/** @type {TableMeta} */ t) => {
    const k = t.name.toLowerCase()
    if (visited.has(k) || visiting.has(k)) return
    visiting.add(k)
    for (const fk of t.foreignKeys || []) {
      const ref = byName.get(fk.refTable.toLowerCase())
      if (ref && ref !== t) visit(ref)
    }
    visiting.delete(k)
    visited.add(k)
    out.push(t)
  }
  for (const t of tables) visit(t)
  return out
}

/**
 * @param {TableMeta} src @param {DbKind} dstKind
 * @param {{ dstInfo?: Partial<ServerInfo> | null, srcInfo?: Partial<ServerInfo> | null }} ctx
 * @returns {TableMeta}
 */
function remapTableForTarget(src, dstKind, ctx) {
  return {
    ...src,
    kind: dstKind,
    columns: src.columns.map(c => ({
      ...c,
      type: mapColumnType(c.type, src.kind, dstKind, ctx).type,
    })),
  }
}

/** @param {TableMeta} src @param {DbKind} dstKind @param {Partial<ServerInfo> | null | undefined} dstInfo */
function collectTypeWarnings(src, dstKind, dstInfo) {
  /** @type {string[]} */
  const out = []
  for (const c of src.columns) {
    const mapped = mapColumnType(c.type, src.kind, dstKind, { dstInfo })
    for (const w of mapped.warnings) out.push(`${c.name}: ${w}`)
  }
  return out
}

/** @param {string | null | undefined} d */
function normalizeDefault(d) {
  if (d === null || d === undefined) return ''
  return String(d).trim().replace(/^'+|'+$/g, '').toLowerCase()
}

/** @param {string} ddl */
function normalizeDdlForCompare(ddl) {
  return String(ddl || '')
    .replace(/--[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}
