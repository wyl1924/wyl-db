// @ts-check
import { formatType } from './common.mjs'

/**
 * Bidirectional, data-driven column type mapping across MySQL, 达梦 DM8, and 人大金仓 KingbaseES.
 *
 * Used by:
 *  - Schema compare (M4) to compare columns across different engines without false noise
 *  - Migration wizard (M5) to propose target DDL and surface conversion warnings
 *
 * @typedef {import('../../../src/core/types.ts').DbKind} DbKind
 * @typedef {import('../../../src/core/types.ts').ColumnType} ColumnType
 * @typedef {import('../../../src/core/types.ts').ServerInfo} ServerInfo
 *
 * @typedef {Object} MappedTypeResult
 * @property {ColumnType} type
 * @property {string} sql
 * @property {string[]} warnings
 */

/**
 * Map a column type from `srcKind` to `dstKind`.
 * @param {ColumnType} src
 * @param {DbKind} srcKind
 * @param {DbKind} dstKind
 * @param {{ dstInfo?: Partial<ServerInfo> | null, srcInfo?: Partial<ServerInfo> | null }} [ctx]
 * @returns {MappedTypeResult}
 */
export function mapColumnType(src, srcKind, dstKind, ctx = {}) {
  if (srcKind === dstKind) {
    return { type: { ...src }, sql: formatType(src), warnings: [] }
  }
  const base = normalizeBase(src.name)
  /** @type {string[]} */
  const warnings = []
  /** @type {ColumnType} */
  let out

  if (srcKind === 'mysql' && dstKind === 'dm') {
    out = mapMysqlToDm(base, src, warnings, ctx.dstInfo)
  } else if (srcKind === 'mysql' && dstKind === 'kingbase') {
    out = mapMysqlToKingbase(base, src, warnings, ctx.dstInfo)
  } else if (srcKind === 'dm' && dstKind === 'mysql') {
    out = mapDmToMysql(base, src, warnings)
  } else if (srcKind === 'dm' && dstKind === 'kingbase') {
    out = mapDmToKingbase(base, src, warnings, ctx.dstInfo)
  } else if (srcKind === 'kingbase' && dstKind === 'mysql') {
    out = mapKingbaseToMysql(base, src, warnings)
  } else if (srcKind === 'kingbase' && dstKind === 'dm') {
    out = mapKingbaseToDm(base, src, warnings, ctx.dstInfo)
  } else if (dstKind === 'xugu') {
    out = mapAnyToXugu(base, src, srcKind, warnings)
  } else if (srcKind === 'xugu') {
    out = mapXuguToTarget(base, src, dstKind, warnings, ctx.dstInfo)
  } else {
    out = mapKingbaseToDm(base, src, warnings, ctx.dstInfo)
  }

  out.raw = formatType(out)
  return { type: out, sql: out.raw, warnings }
}

/** @param {string} name */
function normalizeBase(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * @param {string} base @param {ColumnType} s @param {string[]} warnings @param {Partial<ServerInfo> | null | undefined} dstInfo
 * @returns {ColumnType}
 */
function mapMysqlToDm(base, s, warnings, dstInfo) {
  const lenInChar = dstInfo?.lengthInChar
  const scaleVarcharLen = (/** @type {number | null | undefined} */ n) => {
    const len = n ?? 255
    if (lenInChar === false) {
      const enlarged = Math.min(32767, Math.ceil(len * 3))
      warnings.push(`达梦 LENGTH_IN_CHAR=0 按字节计算，VARCHAR(${len}) 已建议放大为 ${enlarged} 字节以容纳中文`)
      return enlarged
    }
    if (lenInChar === undefined) {
      warnings.push('目标达梦实例未探测 LENGTH_IN_CHAR；若按字节计算，含中文列需放大长度')
    }
    return Math.min(32767, len)
  }

  if (base === 'tinyint' && s.length === 1) {
    warnings.push('TINYINT(1) 按布尔值映射为 BIT；若实际存 0~9 数值请改为 TINYINT')
    return { name: 'bit', raw: 'BIT' }
  }
  if (base === 'bit') return { name: 'bit', raw: 'BIT' }
  if (base === 'tinyint') return s.unsigned ? { name: 'smallint', raw: 'SMALLINT' } : { name: 'tinyint', raw: 'TINYINT' }
  if (base === 'smallint') return s.unsigned ? { name: 'int', raw: 'INT' } : { name: 'smallint', raw: 'SMALLINT' }
  if (base === 'mediumint') return { name: 'int', raw: 'INT' }
  if (base === 'int' || base === 'integer') {
    if (s.unsigned) {
      warnings.push('无符号 INT UNSIGNED 已放宽为 BIGINT')
      return { name: 'bigint', raw: 'BIGINT' }
    }
    return { name: 'int', raw: 'INT' }
  }
  if (base === 'bigint') {
    if (s.unsigned) {
      warnings.push('无符号 BIGINT UNSIGNED 超出有符号范围，已放宽为 DECIMAL(20,0)')
      return { name: 'decimal', precision: 20, scale: 0, raw: 'DECIMAL(20,0)' }
    }
    return { name: 'bigint', raw: 'BIGINT' }
  }
  if (base === 'float') return { name: 'real', raw: 'REAL' }
  if (base === 'double' || base === 'double precision') return { name: 'double', raw: 'DOUBLE' }
  if (base === 'decimal' || base === 'numeric' || base === 'dec') {
    return { name: 'decimal', precision: s.precision ?? 18, scale: s.scale ?? 0, raw: '' }
  }
  if (base === 'char') return { name: 'char', length: scaleVarcharLen(s.length ?? 1), raw: '' }
  if (base === 'varchar') {
    const n = s.length ?? 255
    if (n > 8188) {
      warnings.push(`VARCHAR(${n}) 超出达梦常规行内长度，已改为 TEXT`)
      return { name: 'text', raw: 'TEXT' }
    }
    return { name: 'varchar', length: scaleVarcharLen(n), lengthUnit: lenInChar ? 'char' : undefined, raw: '' }
  }
  if (base === 'tinytext' || base === 'text' || base === 'mediumtext') return { name: 'text', raw: 'TEXT' }
  if (base === 'longtext') return { name: 'clob', raw: 'CLOB' }
  if (base === 'tinyblob' || base === 'blob' || base === 'mediumblob' || base === 'longblob') return { name: 'blob', raw: 'BLOB' }
  if (base === 'binary') return { name: 'binary', length: s.length ?? 1, raw: '' }
  if (base === 'varbinary') return { name: 'varbinary', length: Math.min(32767, s.length ?? 255), raw: '' }
  if (base === 'date') {
    warnings.push('若源数据含 0000-00-00 零日期，迁移时将转为 NULL 并记录警告')
    return { name: 'date', raw: 'DATE' }
  }
  if (base === 'datetime') {
    warnings.push('若源数据含 0000-00-00 00:00:00 零日期，迁移时将转为 NULL 并记录警告')
    return { name: 'datetime', precision: s.precision ?? undefined, raw: '' }
  }
  if (base === 'timestamp') return { name: 'timestamp', precision: s.precision ?? undefined, raw: '' }
  if (base === 'time') return { name: 'time', precision: s.precision ?? undefined, raw: '' }
  if (base === 'year') return { name: 'smallint', raw: 'SMALLINT' }
  if (base === 'json') {
    warnings.push('JSON 映射为 CLOB（建议按需追加 CHECK (col IS JSON) 约束）')
    return { name: 'clob', raw: 'CLOB' }
  }
  if (base === 'enum') {
    const maxLen = Math.max(16, ...(s.values || []).map(v => v.length * 2))
    warnings.push(`ENUM(${(s.values || []).join(',')}) 映射为 VARCHAR(${maxLen})，需保留 CHECK 约束`)
    return { name: 'varchar', length: maxLen, raw: '' }
  }
  if (base === 'set') {
    warnings.push('SET 类型映射为 VARCHAR(255)（逗号分隔字符串）')
    return { name: 'varchar', length: 255, raw: '' }
  }
  warnings.push(`未内置映射规则的类型 ${s.raw}，按原名保留，请人工核对`)
  return { ...s }
}

/**
 * @param {string} base @param {ColumnType} s @param {string[]} warnings @param {Partial<ServerInfo> | null | undefined} dstInfo
 * @returns {ColumnType}
 */
function mapMysqlToKingbase(base, s, warnings, dstInfo) {
  const isOracleMode = dstInfo?.compatMode === 'oracle'
  if (isOracleMode) {
    warnings.push('目标金仓处于 Oracle 兼容模式，注意空字符串 "" 会等同 NULL')
  }
  if (base === 'tinyint' && s.length === 1) {
    warnings.push('TINYINT(1) 按布尔值映射为 BOOLEAN；若存小整数请改为 SMALLINT')
    return { name: 'boolean', raw: 'BOOLEAN' }
  }
  if (base === 'bit') return s.length === 1 || s.length == null ? { name: 'boolean', raw: 'BOOLEAN' } : { name: 'bit varying', length: s.length, raw: '' }
  if (base === 'tinyint' || base === 'smallint') return s.unsigned && base === 'smallint' ? { name: 'int', raw: 'INT' } : { name: 'smallint', raw: 'SMALLINT' }
  if (base === 'mediumint') return { name: 'int', raw: 'INT' }
  if (base === 'int' || base === 'integer') {
    if (s.unsigned) {
      warnings.push('无符号 INT UNSIGNED 已放宽为 BIGINT')
      return { name: 'bigint', raw: 'BIGINT' }
    }
    return { name: 'int', raw: 'INT' }
  }
  if (base === 'bigint') {
    if (s.unsigned) {
      warnings.push('无符号 BIGINT UNSIGNED 已放宽为 NUMERIC(20,0)')
      return { name: 'numeric', precision: 20, scale: 0, raw: '' }
    }
    return { name: 'bigint', raw: 'BIGINT' }
  }
  if (base === 'float') return { name: 'real', raw: 'REAL' }
  if (base === 'double' || base === 'double precision') return { name: 'double precision', raw: 'DOUBLE PRECISION' }
  if (base === 'decimal' || base === 'numeric' || base === 'dec') {
    return { name: 'numeric', precision: s.precision ?? 18, scale: s.scale ?? 0, raw: '' }
  }
  if (base === 'char') return { name: 'char', length: s.length ?? 1, raw: '' }
  if (base === 'varchar') return { name: 'varchar', length: s.length ?? 255, raw: '' }
  if (base === 'tinytext' || base === 'text' || base === 'mediumtext' || base === 'longtext') return { name: isOracleMode ? 'clob' : 'text', raw: '' }
  if (base === 'tinyblob' || base === 'blob' || base === 'mediumblob' || base === 'longblob' || base === 'binary' || base === 'varbinary') {
    return { name: 'bytea', raw: 'BYTEA' }
  }
  if (base === 'date') {
    warnings.push('若源数据含 0000-00-00 零日期，迁移时将转为 NULL 并记录警告')
    return { name: 'date', raw: 'DATE' }
  }
  if (base === 'datetime' || base === 'timestamp') {
    if (base === 'datetime') warnings.push('若源数据含 0000-00-00 00:00:00 零日期，迁移时将转为 NULL 并记录警告')
    return { name: 'timestamp', precision: s.precision ?? undefined, raw: '' }
  }
  if (base === 'time') return { name: 'time', precision: s.precision ?? undefined, raw: '' }
  if (base === 'year') return { name: 'smallint', raw: 'SMALLINT' }
  if (base === 'json') return isOracleMode ? { name: 'clob', raw: 'CLOB' } : { name: 'jsonb', raw: 'JSONB' }
  if (base === 'enum') {
    const maxLen = Math.max(16, ...(s.values || []).map(v => v.length * 2))
    warnings.push(`ENUM(${(s.values || []).join(',')}) 映射为 VARCHAR(${maxLen})，建议追加 CHECK 约束`)
    return { name: 'varchar', length: maxLen, raw: '' }
  }
  if (base === 'set') return { name: 'varchar', length: 255, raw: '' }
  warnings.push(`未内置映射规则的类型 ${s.raw}，按原名保留，请人工核对`)
  return { ...s }
}

/** @param {string} base @param {ColumnType} s @param {string[]} warnings @returns {ColumnType} */
function mapDmToMysql(base, s, warnings) {
  if (base === 'bit') return { name: 'tinyint', length: 1, raw: 'TINYINT(1)' }
  if (base === 'tinyint' || base === 'byte') return { name: 'tinyint', raw: 'TINYINT' }
  if (base === 'smallint') return { name: 'smallint', raw: 'SMALLINT' }
  if (base === 'int' || base === 'integer' || base === 'pls_integer') return { name: 'int', raw: 'INT' }
  if (base === 'bigint') return { name: 'bigint', raw: 'BIGINT' }
  if (base === 'number' || base === 'numeric' || base === 'decimal' || base === 'dec') {
    if (s.precision == null) {
      warnings.push('达梦无精度 NUMBER 映射为 DECIMAL(38,10)，请按业务调整')
      return { name: 'decimal', precision: 38, scale: 10, raw: '' }
    }
    if ((s.scale ?? 0) === 0 && s.precision <= 9) return { name: 'int', raw: 'INT' }
    if ((s.scale ?? 0) === 0 && s.precision <= 18) return { name: 'bigint', raw: 'BIGINT' }
    return { name: 'decimal', precision: Math.min(65, s.precision), scale: s.scale ?? 0, raw: '' }
  }
  if (base === 'real' || base === 'float') return { name: 'double', raw: 'DOUBLE' }
  if (base === 'double' || base === 'double precision') return { name: 'double', raw: 'DOUBLE' }
  if (base === 'char' || base === 'character' || base === 'nchar') return { name: 'char', length: Math.min(255, s.length ?? 1), raw: '' }
  if (base === 'varchar' || base === 'varchar2' || base === 'nvarchar' || base === 'nvarchar2') {
    const n = s.length ?? 255
    if (n > 16383) {
      warnings.push(`达梦 ${base.toUpperCase()}(${n}) 超过 MySQL utf8mb4 行内限制，已转为 LONGTEXT`)
      return { name: 'longtext', raw: 'LONGTEXT' }
    }
    return { name: 'varchar', length: n, raw: '' }
  }
  if (base === 'text' || base === 'clob' || base === 'long' || base === 'longvarchar') return { name: 'longtext', raw: 'LONGTEXT' }
  if (base === 'blob' || base === 'image' || base === 'longvarbinary') return { name: 'longblob', raw: 'LONGBLOB' }
  if (base === 'binary') return { name: 'binary', length: Math.min(255, s.length ?? 1), raw: '' }
  if (base === 'varbinary' || base === 'raw') return { name: 'varbinary', length: s.length ?? 255, raw: '' }
  if (base === 'date') return { name: 'date', raw: 'DATE' }
  if (base === 'time' || base.startsWith('time ')) return { name: 'time', precision: s.precision ?? undefined, raw: '' }
  if (base === 'datetime' || base.startsWith('timestamp')) return { name: 'datetime', precision: s.precision ?? undefined, raw: '' }
  warnings.push(`未内置映射规则的类型 ${s.raw}，按原名保留，请人工核对`)
  return { ...s }
}

/** @param {string} base @param {ColumnType} s @param {string[]} warnings @param {Partial<ServerInfo> | null | undefined} dstInfo @returns {ColumnType} */
function mapDmToKingbase(base, s, warnings, dstInfo) {
  const isOracleMode = dstInfo?.compatMode === 'oracle'
  if (base === 'bit') return { name: 'boolean', raw: 'BOOLEAN' }
  if (base === 'tinyint' || base === 'byte' || base === 'smallint') return { name: 'smallint', raw: 'SMALLINT' }
  if (base === 'int' || base === 'integer' || base === 'pls_integer') return { name: 'int', raw: 'INT' }
  if (base === 'bigint') return { name: 'bigint', raw: 'BIGINT' }
  if (base === 'number' || base === 'numeric' || base === 'decimal' || base === 'dec') {
    return { name: 'numeric', precision: s.precision ?? undefined, scale: s.scale ?? undefined, raw: '' }
  }
  if (base === 'real') return { name: 'real', raw: 'REAL' }
  if (base === 'float' || base === 'double' || base === 'double precision') return { name: 'double precision', raw: 'DOUBLE PRECISION' }
  if (base === 'char' || base === 'character' || base === 'nchar') return { name: 'char', length: s.length ?? 1, raw: '' }
  if (base === 'varchar' || base === 'varchar2' || base === 'nvarchar' || base === 'nvarchar2') return { name: 'varchar', length: s.length ?? 255, raw: '' }
  if (base === 'text' || base === 'clob' || base === 'long' || base === 'longvarchar') return { name: isOracleMode ? 'clob' : 'text', raw: '' }
  if (base === 'blob' || base === 'image' || base === 'binary' || base === 'varbinary' || base === 'raw' || base === 'longvarbinary') {
    return { name: 'bytea', raw: 'BYTEA' }
  }
  if (base === 'date') return { name: 'date', raw: 'DATE' }
  if (base === 'time' || base.startsWith('time ')) return { name: 'time', precision: s.precision ?? undefined, raw: '' }
  if (base === 'datetime' || base.startsWith('timestamp')) return { name: 'timestamp', precision: s.precision ?? undefined, raw: '' }
  warnings.push(`未内置映射规则的类型 ${s.raw}，按原名保留，请人工核对`)
  return { ...s }
}

/** @param {string} base @param {ColumnType} s @param {string[]} warnings @returns {ColumnType} */
function mapKingbaseToMysql(base, s, warnings) {
  if (base === 'boolean' || base === 'bool') return { name: 'tinyint', length: 1, raw: 'TINYINT(1)' }
  if (base === 'smallint' || base === 'int2') return { name: 'smallint', raw: 'SMALLINT' }
  if (base === 'int' || base === 'integer' || base === 'int4') return { name: 'int', raw: 'INT' }
  if (base === 'bigint' || base === 'int8') return { name: 'bigint', raw: 'BIGINT' }
  if (base === 'numeric' || base === 'decimal' || base === 'number') {
    if (s.precision == null) {
      warnings.push('无精度 NUMERIC 映射为 DECIMAL(38,10)，请按业务调整')
      return { name: 'decimal', precision: 38, scale: 10, raw: '' }
    }
    return { name: 'decimal', precision: Math.min(65, s.precision), scale: s.scale ?? 0, raw: '' }
  }
  if (base === 'real' || base === 'float4') return { name: 'float', raw: 'FLOAT' }
  if (base === 'double precision' || base === 'float8') return { name: 'double', raw: 'DOUBLE' }
  if (base === 'character' || base === 'char' || base === 'bpchar') return { name: 'char', length: Math.min(255, s.length ?? 1), raw: '' }
  if (base === 'character varying' || base === 'varchar' || base === 'varchar2') {
    const n = s.length ?? 255
    if (n > 16383) return { name: 'longtext', raw: 'LONGTEXT' }
    return { name: 'varchar', length: n, raw: '' }
  }
  if (base === 'text' || base === 'clob') return { name: 'longtext', raw: 'LONGTEXT' }
  if (base === 'bytea' || base === 'blob') return { name: 'longblob', raw: 'LONGBLOB' }
  if (base === 'json' || base === 'jsonb') return { name: 'json', raw: 'JSON' }
  if (base === 'uuid') return { name: 'char', length: 36, raw: 'CHAR(36)' }
  if (base === 'date') return { name: 'date', raw: 'DATE' }
  if (base.startsWith('time ') || base === 'time') return { name: 'time', precision: s.precision ?? undefined, raw: '' }
  if (base.startsWith('timestamp')) return { name: 'datetime', precision: s.precision ?? undefined, raw: '' }
  warnings.push(`未内置映射规则的类型 ${s.raw}，按原名保留，请人工核对`)
  return { ...s }
}

/** @param {string} base @param {ColumnType} s @param {string[]} warnings @param {Partial<ServerInfo> | null | undefined} dstInfo @returns {ColumnType} */
function mapKingbaseToDm(base, s, warnings, dstInfo) {
  const lenInChar = dstInfo?.lengthInChar
  if (base === 'boolean' || base === 'bool') return { name: 'bit', raw: 'BIT' }
  if (base === 'smallint' || base === 'int2') return { name: 'smallint', raw: 'SMALLINT' }
  if (base === 'int' || base === 'integer' || base === 'int4') return { name: 'int', raw: 'INT' }
  if (base === 'bigint' || base === 'int8') return { name: 'bigint', raw: 'BIGINT' }
  if (base === 'numeric' || base === 'decimal' || base === 'number') {
    return { name: 'decimal', precision: s.precision ?? undefined, scale: s.scale ?? undefined, raw: '' }
  }
  if (base === 'real' || base === 'float4') return { name: 'real', raw: 'REAL' }
  if (base === 'double precision' || base === 'float8') return { name: 'double', raw: 'DOUBLE' }
  if (base === 'character' || base === 'char' || base === 'bpchar') return { name: 'char', length: s.length ?? 1, raw: '' }
  if (base === 'character varying' || base === 'varchar' || base === 'varchar2') {
    const n = s.length ?? 255
    if (lenInChar === false) {
      warnings.push(`达梦 LENGTH_IN_CHAR=0 按字节计，VARCHAR(${n}) 已放大为 ${Math.min(32767, n * 3)}`)
      return { name: 'varchar', length: Math.min(32767, n * 3), raw: '' }
    }
    return { name: 'varchar', length: n, raw: '' }
  }
  if (base === 'text' || base === 'clob') return { name: 'text', raw: 'TEXT' }
  if (base === 'bytea' || base === 'blob') return { name: 'blob', raw: 'BLOB' }
  if (base === 'json' || base === 'jsonb') {
    warnings.push('JSON/JSONB 映射为 CLOB')
    return { name: 'clob', raw: 'CLOB' }
  }
  if (base === 'uuid') return { name: 'varchar', length: 36, raw: 'VARCHAR(36)' }
  if (base === 'date') return { name: 'date', raw: 'DATE' }
  if (base.startsWith('time ') || base === 'time') return { name: 'time', precision: s.precision ?? undefined, raw: '' }
  if (base.startsWith('timestamp')) return { name: 'datetime', precision: s.precision ?? undefined, raw: '' }
  warnings.push(`未内置映射规则的类型 ${s.raw}，按原名保留，请人工核对`)
  return { ...s }
}

/**
 * Canonical semantic family for cross-dialect equality comparisons in schema diff.
 * @param {ColumnType} t
 * @param {DbKind} kind
 */
export function canonicalTypeSignature(t, kind) {
  const b = normalizeBase(t.name)
  if (b === 'bit' && (!t.length || t.length === 1)) return 'bool'
  if (b === 'boolean' || b === 'bool') return 'bool'
  if (b === 'tinyint' && t.length === 1) return 'bool'
  if (b === 'tinyint' || b === 'byte') return t.unsigned ? 'smallint' : 'tinyint'
  if (b === 'smallint' || b === 'int2') return t.unsigned ? 'int' : 'smallint'
  if (b === 'int' || b === 'integer' || b === 'int4' || b === 'mediumint' || b === 'pls_integer') return t.unsigned ? 'bigint' : 'int'
  if (b === 'bigint' || b === 'int8') return t.unsigned ? 'decimal(20,0)' : 'bigint'
  if (b === 'decimal' || b === 'numeric' || b === 'number' || b === 'dec') {
    return `decimal(${t.precision ?? ''},${t.scale ?? 0})`
  }
  if (b === 'real' || b === 'float4' || (kind === 'mysql' && b === 'float')) return 'float'
  if (b === 'double' || b === 'double precision' || b === 'float8') return 'double'
  if (b === 'char' || b === 'character' || b === 'bpchar' || b === 'nchar') return `char(${t.length ?? 1})`
  if (b === 'varchar' || b === 'varchar2' || b === 'character varying' || b === 'nvarchar' || b === 'nvarchar2') {
    return `varchar(${t.length ?? ''})`
  }
  if (b === 'tinytext' || b === 'text' || b === 'mediumtext' || b === 'longtext' || b === 'clob' || b === 'long') return 'text'
  if (b === 'blob' || b === 'tinyblob' || b === 'mediumblob' || b === 'longblob' || b === 'bytea' || b === 'image') return 'blob'
  if (b === 'json' || b === 'jsonb') return 'json'
  if (b === 'date') return 'date'
  if (b.startsWith('datetime') || b.startsWith('timestamp')) return `timestamp(${t.precision ?? ''})`
  if (b.startsWith('time')) return `time(${t.precision ?? ''})`
  if (b === 'guid') return 'uuid'
  return formatType(t).toLowerCase()
}

/**
 * Map MySQL / DM8 / KingbaseES types into 虚谷 XuguDB types.
 * @param {string} base @param {ColumnType} s @param {DbKind} srcKind @param {string[]} warnings
 * @returns {ColumnType}
 */
function mapAnyToXugu(base, s, srcKind, warnings) {
  if ((base === 'tinyint' && s.length === 1) || base === 'bit' || base === 'boolean' || base === 'bool') {
    if (base === 'tinyint') warnings.push('TINYINT(1) 按布尔值映射为 BOOLEAN；若实际存整数请改为 TINYINT')
    return { name: 'boolean', raw: 'BOOLEAN' }
  }
  if (base === 'tinyint' || base === 'byte') return s.unsigned ? { name: 'smallint', raw: 'SMALLINT' } : { name: 'tinyint', raw: 'TINYINT' }
  if (base === 'smallint' || base === 'int2') return s.unsigned ? { name: 'int', raw: 'INT' } : { name: 'smallint', raw: 'SMALLINT' }
  if (base === 'mediumint' || base === 'int' || base === 'integer' || base === 'int4' || base === 'pls_integer') {
    if (s.unsigned) {
      warnings.push('无符号 INT UNSIGNED 已放宽为 BIGINT')
      return { name: 'bigint', raw: 'BIGINT' }
    }
    return { name: 'int', raw: 'INT' }
  }
  if (base === 'bigint' || base === 'int8') {
    if (s.unsigned) {
      warnings.push('无符号 BIGINT UNSIGNED 已放宽为 NUMERIC(20,0)')
      return { name: 'numeric', precision: 20, scale: 0, raw: '' }
    }
    return { name: 'bigint', raw: 'BIGINT' }
  }
  if (base === 'decimal' || base === 'numeric' || base === 'number' || base === 'dec') {
    return { name: 'numeric', precision: s.precision ?? 18, scale: s.scale ?? 0, raw: '' }
  }
  if (base === 'real' || base === 'float4' || (srcKind === 'mysql' && base === 'float')) return { name: 'float', raw: 'FLOAT' }
  if (base === 'float' || base === 'double' || base === 'double precision' || base === 'float8') return { name: 'double', raw: 'DOUBLE' }
  if (base === 'char' || base === 'character' || base === 'bpchar' || base === 'nchar') return { name: 'char', length: s.length ?? 1, raw: '' }
  if (base === 'varchar' || base === 'varchar2' || base === 'character varying' || base === 'nvarchar' || base === 'nvarchar2') {
    const n = s.length ?? 255
    if (n > 8000) {
      warnings.push(`VARCHAR(${n}) 较长，虚谷建议改用 CLOB`)
      return { name: 'clob', raw: 'CLOB' }
    }
    return { name: 'varchar', length: n, raw: '' }
  }
  if (base === 'tinytext' || base === 'text' || base === 'mediumtext' || base === 'longtext' || base === 'clob' || base === 'long') {
    return { name: 'clob', raw: 'CLOB' }
  }
  if (base === 'tinyblob' || base === 'blob' || base === 'mediumblob' || base === 'longblob' || base === 'bytea' || base === 'image') {
    return { name: 'blob', raw: 'BLOB' }
  }
  if (base === 'binary' || base === 'varbinary' || base === 'raw') {
    return { name: 'varbinary', length: s.length ?? 255, raw: '' }
  }
  if (base === 'uuid') return { name: 'guid', raw: 'GUID' }
  if (base === 'json' || base === 'jsonb') {
    warnings.push('JSON/JSONB 映射为 CLOB（应用层按 JSON 校验）')
    return { name: 'clob', raw: 'CLOB' }
  }
  if (base === 'enum') {
    const maxLen = Math.max(16, ...(s.values || []).map(v => v.length * 2))
    warnings.push(`ENUM(${(s.values || []).join(',')}) 映射为 VARCHAR(${maxLen})，建议追加 CHECK 约束`)
    return { name: 'varchar', length: maxLen, raw: '' }
  }
  if (base === 'set') return { name: 'varchar', length: 255, raw: '' }
  if (base === 'year') return { name: 'smallint', raw: 'SMALLINT' }
  if (base === 'date') {
    if (srcKind === 'mysql') warnings.push('若源数据含 0000-00-00 零日期，迁移时将转为 NULL 并记录警告')
    return { name: 'date', raw: 'DATE' }
  }
  if (base === 'time' || base.startsWith('time ')) return { name: 'time', precision: s.precision ?? undefined, raw: '' }
  if (base === 'datetime' || base.startsWith('timestamp')) {
    if (srcKind === 'mysql' && base === 'datetime') warnings.push('若源数据含 0000-00-00 00:00:00 零日期，迁移时将转为 NULL 并记录警告')
    return { name: 'datetime', precision: s.precision ?? undefined, raw: '' }
  }
  warnings.push(`未内置虚谷映射规则的类型 ${s.raw}，按原名保留，请人工核对`)
  return { ...s }
}

/**
 * Map 虚谷 XuguDB types to MySQL / DM8 / KingbaseES.
 * @param {string} base @param {ColumnType} s @param {DbKind} dstKind @param {string[]} warnings @param {Partial<ServerInfo> | null | undefined} dstInfo
 * @returns {ColumnType}
 */
function mapXuguToTarget(base, s, dstKind, warnings, dstInfo) {
  if (base === 'guid') {
    if (dstKind === 'kingbase') return { name: 'uuid', raw: 'UUID' }
    if (dstKind === 'dm') return { name: 'varchar', length: 36, raw: 'VARCHAR(36)' }
    return { name: 'char', length: 36, raw: 'CHAR(36)' }
  }
  // Normalise XuGuDB spellings to Kingbase-like base names and delegate cleanly.
  if (dstKind === 'mysql') return mapKingbaseToMysql(base === 'clob' ? 'text' : base === 'blob' ? 'bytea' : base === 'datetime' ? 'timestamp' : base, s, warnings)
  if (dstKind === 'dm') return mapKingbaseToDm(base === 'clob' ? 'text' : base === 'blob' ? 'bytea' : base === 'datetime' ? 'timestamp' : base, s, warnings, dstInfo)
  return mapDmToKingbase(base === 'boolean' ? 'bit' : base === 'numeric' ? 'number' : base === 'float' ? 'real' : base, s, warnings, dstInfo)
}
