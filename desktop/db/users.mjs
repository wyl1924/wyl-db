// @ts-check
import { num, rowsToObjects, str } from './dialects/common.mjs'
import { formatLiteral, sqlStringLiteral } from './dialects/ddl.mjs'
import { qualifyTable, quoteIdent } from './dialects/index.mjs'

/**
 * Cross-dialect database user, role & privilege management
 * for MySQL, 达梦 DM8, 人大金仓 KingbaseES, and 虚谷 XuguDB.
 *
 * All mutating builders return executable SQL statements without trailing semicolons.
 * Call `redactPasswordSql(sql)` before returning SQL strings to UI logs or previews.
 *
 * @typedef {import('../../src/core/types.ts').DbKind} DbKind
 * @typedef {import('../../src/core/types.ts').DbUserSummary} DbUserSummary
 * @typedef {import('../../src/core/types.ts').DbGrantEntry} DbGrantEntry
 * @typedef {import('../../src/core/types.ts').DbUserDetail} DbUserDetail
 * @typedef {import('../../src/core/types.ts').CreateUserInput} CreateUserInput
 * @typedef {import('../../src/core/types.ts').AlterUserInput} AlterUserInput
 * @typedef {import('../../src/core/types.ts').GrantRevokeInput} GrantRevokeInput
 * @typedef {import('./drivers/index.mjs').DriverConnection} DriverConnection
 */

const MYSQL_SYSTEM_USERS = new Set(['root', 'mysql.sys', 'mysql.session', 'mysql.infoschema'])
const DM_SYSTEM_USERS = new Set(['SYS', 'SYSDBA', 'SYSAUDITOR', 'SYSSSO', 'CTISYS', 'SYSJOB'])
const KINGBASE_SYSTEM_USERS = new Set(['system', 'kingbase', 'postgres', 'sao', 'sso'])
const XUGU_SYSTEM_USERS = new Set(['SYS', 'SYSDBA', 'SYSAUDITOR', 'SYSSSO'])

const MYSQL_PRIVILEGES = [
  'ALL PRIVILEGES',
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'CREATE',
  'DROP',
  'ALTER',
  'INDEX',
  'REFERENCES',
  'CREATE VIEW',
  'SHOW VIEW',
  'CREATE ROUTINE',
  'ALTER ROUTINE',
  'EXECUTE',
  'TRIGGER',
  'EVENT',
  'CREATE TEMPORARY TABLES',
  'LOCK TABLES',
  'PROCESS',
  'RELOAD',
  'SHOW DATABASES',
  'SUPER',
  'GRANT OPTION',
]

const DM_GLOBAL_PRIVILEGES = [
  'CREATE SESSION',
  'CREATE TABLE',
  'CREATE VIEW',
  'CREATE INDEX',
  'CREATE SEQUENCE',
  'CREATE PROCEDURE',
  'CREATE TRIGGER',
  'CREATE SCHEMA',
  'SELECT ANY TABLE',
  'INSERT ANY TABLE',
  'UPDATE ANY TABLE',
  'DELETE ANY TABLE',
  'ALTER ANY TABLE',
  'DROP ANY TABLE',
]

const DM_OBJECT_PRIVILEGES = ['ALL', 'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'REFERENCES']
const DM_FALLBACK_ROLES = ['PUBLIC', 'RESOURCE', 'DBA', 'SOI', 'SVI', 'VTI']

const KB_DB_PRIVILEGES = ['ALL', 'CONNECT', 'CREATE', 'TEMP']
const KB_SCHEMA_PRIVILEGES = ['ALL', 'USAGE', 'CREATE']
const KB_TABLE_PRIVILEGES = ['ALL', 'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']

const XUGU_GLOBAL_PRIVILEGES = [
  'CREATE TABLE',
  'CREATE VIEW',
  'CREATE INDEX',
  'CREATE SEQUENCE',
  'CREATE PROCEDURE',
  'CREATE TRIGGER',
  'SELECT ANY TABLE',
  'INSERT ANY TABLE',
  'UPDATE ANY TABLE',
  'DELETE ANY TABLE',
]
const XUGU_OBJECT_PRIVILEGES = ['ALL', 'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'REFERENCES']
const XUGU_FALLBACK_ROLES = ['PUBLIC', 'DBA', 'RESOURCE']

/** @param {DbKind} kind */
export function getAvailablePrivileges(kind) {
  if (kind === 'mysql') {
    return { global: MYSQL_PRIVILEGES, database: MYSQL_PRIVILEGES.filter(p => !['PROCESS', 'RELOAD', 'SHOW DATABASES', 'SUPER'].includes(p)), table: ['ALL PRIVILEGES', 'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'DROP', 'ALTER', 'INDEX', 'REFERENCES', 'CREATE VIEW', 'SHOW VIEW', 'TRIGGER', 'GRANT OPTION'] }
  }
  if (kind === 'dm') {
    return { global: DM_GLOBAL_PRIVILEGES, schema: DM_OBJECT_PRIVILEGES, table: DM_OBJECT_PRIVILEGES }
  }
  if (kind === 'kingbase') {
    return { database: KB_DB_PRIVILEGES, schema: KB_SCHEMA_PRIVILEGES, table: KB_TABLE_PRIVILEGES }
  }
  return { global: XUGU_GLOBAL_PRIVILEGES, schema: XUGU_OBJECT_PRIVILEGES, table: XUGU_OBJECT_PRIVILEGES }
}

/** @param {unknown} v */
function asBool(v) {
  if (v === true || v === 1) return true
  const s = str(v).trim().toUpperCase()
  return s === 'Y' || s === 'YES' || s === 'T' || s === 'TRUE' || s === '1'
}

/**
 * Mask password literals in generated SQL for safe preview, toast, and audit display.
 * @param {string} sql
 * @returns {string}
 */
export function redactPasswordSql(sql) {
  return String(sql)
    .replace(/(IDENTIFIED\s+(?:WITH\s+\S+\s+)?BY\s+)'(?:''|\\.|[^'\\])*'/gi, "$1'******'")
    .replace(/(IDENTIFIED\s+(?:WITH\s+\S+\s+)?BY\s+)"(?:""|[^"])*"/gi, '$1"******"')
    .replace(/(\bPASSWORD\s+)'(?:''|\\.|[^'\\])*'/gi, "$1'******'")
}

/**
 * Format a user account specifier for `kind`.
 * @param {DbKind} kind @param {string} name @param {string} [host]
 */
export function formatAccount(kind, name, host) {
  const cleanName = String(name || '').trim()
  if (!cleanName) throw new Error('用户名不能为空')
  if (kind === 'mysql') {
    const cleanHost = String(host || '%').trim() || '%'
    return `${formatLiteral(cleanName, 'mysql')}@${formatLiteral(cleanHost, 'mysql')}`
  }
  return quoteIdent(kind, cleanName)
}

/**
 * Parse a role spec like "role@host" or bare "role" for MySQL GRANT/REVOKE role statements.
 * @param {string} raw
 */
function formatMysqlRole(raw) {
  const t = String(raw || '').trim()
  if (!t) throw new Error('角色名不能为空')
  const at = t.lastIndexOf('@')
  if (at > 0) {
    const roleName = stripWrappingQuotes(t.slice(0, at))
    const roleHost = stripWrappingQuotes(t.slice(at + 1)) || '%'
    return `${formatLiteral(roleName, 'mysql')}@${formatLiteral(roleHost, 'mysql')}`
  }
  return formatLiteral(stripWrappingQuotes(t), 'mysql')
}

/** @param {string} s */
function stripWrappingQuotes(s) {
  const t = s.trim()
  if ((t.startsWith('`') && t.endsWith('`')) || (t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) {
    const q = t[0]
    return t.slice(1, -1).replaceAll(q + q, q)
  }
  return t
}

/** @param {string} raw */
function splitCommaPreservingParens(raw) {
  /** @type {string[]} */
  const out = []
  let depth = 0
  let cur = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === '(') depth++
    else if (ch === ')') depth = Math.max(0, depth - 1)
    if (ch === ',' && depth === 0) {
      if (cur.trim()) out.push(cur.trim())
      cur = ''
    } else {
      cur += ch
    }
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

/**
 * Parse a single MySQL `SHOW GRANTS` line into a structured `DbGrantEntry`.
 * @param {string} rawLine
 * @returns {DbGrantEntry}
 */
export function parseMysqlGrantLine(rawLine) {
  const statement = String(rawLine || '').trim()
  const withGrantOption = /\bWITH\s+GRANT\s+OPTION\s*$/i.test(statement)
  const body = statement.replace(/\s+WITH\s+GRANT\s+OPTION\s*$/i, '')

  // Privilege grant: GRANT <privs> ON <target> TO <grantee>
  const privMatch = /^GRANT\s+(.+?)\s+ON\s+(.+?)\s+TO\s+/i.exec(body)
  if (privMatch) {
    const privList = splitCommaPreservingParens(privMatch[1]).map(p => p.trim())
    const targetRaw = privMatch[2].trim()
    /** @type {'global' | 'database' | 'table'} */
    let scope = 'table'
    let target = targetRaw
    if (targetRaw === '*.*') {
      scope = 'global'
      target = '*.*'
    } else if (/^(`(?:``|[^`])+`|[^.\s]+)\.\*$/.test(targetRaw)) {
      scope = 'database'
      target = stripWrappingQuotes(targetRaw.slice(0, -2))
    } else {
      const dotMatch = /^(`(?:``|[^`])+`|[^.\s]+)\.(`(?:``|[^`])+`|[^.\s]+)$/.exec(targetRaw)
      if (dotMatch) {
        scope = 'table'
        target = `${stripWrappingQuotes(dotMatch[1])}.${stripWrappingQuotes(dotMatch[2])}`
      }
    }
    return { statement, scope, target, privileges: privList, withGrantOption }
  }

  // Role grant: GRANT `role`@`%`, ... TO `user`@`%`
  const roleMatch = /^GRANT\s+(.+?)\s+TO\s+/i.exec(body)
  if (roleMatch) {
    const roles = splitCommaPreservingParens(roleMatch[1]).map(r => {
      const at = r.lastIndexOf('@')
      if (at > 0) return `${stripWrappingQuotes(r.slice(0, at))}@${stripWrappingQuotes(r.slice(at + 1))}`
      return stripWrappingQuotes(r)
    })
    return { statement, scope: 'role', target: roles.join(', '), privileges: roles, withGrantOption: /\bWITH\s+ADMIN\s+OPTION\s*$/i.test(statement) }
  }

  return { statement, scope: 'global', target: '*.*', privileges: [statement], withGrantOption }
}

/** @param {string} val @param {DbKind} kind */
function quotePassword(val, kind) {
  if (kind === 'dm') return quoteIdent('dm', val)
  if (kind === 'xugu') return sqlStringLiteral(val)
  return formatLiteral(val, kind)
}

/** @param {string} priv */
function cleanPrivToken(priv) {
  const t = String(priv || '').trim()
  if (!t) return ''
  // Restrict privilege tokens to expected SQL privilege chars to prevent injection.
  if (!/^[A-Za-z][A-Za-z0-9_ ()`,]*$/.test(t)) {
    throw new Error(`无效的权限标识：${t}`)
  }
  return t.toUpperCase()
}

/**
 * Build CREATE USER / CREATE ROLE SQL statements.
 * @param {DbKind} kind
 * @param {CreateUserInput} input
 * @returns {string[]}
 */
export function buildCreateUserSql(kind, input) {
  const name = String(input.name || '').trim()
  if (!name) throw new Error('用户名不能为空')
  const pwd = input.password ?? ''
  /** @type {string[]} */
  const stmts = []

  if (kind === 'mysql') {
    const acct = formatAccount('mysql', name, input.host)
    let sql = `CREATE USER ${acct}`
    if (input.authPlugin && /^[A-Za-z0-9_]+$/.test(input.authPlugin)) {
      sql += ` IDENTIFIED WITH ${input.authPlugin} BY ${quotePassword(pwd, 'mysql')}`
    } else if (pwd !== '') {
      sql += ` IDENTIFIED BY ${quotePassword(pwd, 'mysql')}`
    }
    if (input.locked) sql += ' ACCOUNT LOCK'
    stmts.push(sql)
    for (const role of input.roles || []) {
      const r = String(role || '').trim()
      if (r) stmts.push(`GRANT ${formatMysqlRole(r)} TO ${acct}`)
    }
    return stmts
  }

  if (kind === 'kingbase') {
    const acct = formatAccount('kingbase', name)
    const opts = [input.canLogin === false || input.locked ? 'NOLOGIN' : 'LOGIN']
    if (input.isSuper) opts.push('SUPERUSER')
    if (pwd !== '') opts.push(`PASSWORD ${quotePassword(pwd, 'kingbase')}`)
    if (input.connLimit != null && Number.isFinite(Number(input.connLimit))) {
      opts.push(`CONNECTION LIMIT ${Math.trunc(Number(input.connLimit))}`)
    }
    if (input.validUntil && String(input.validUntil).trim()) {
      opts.push(`VALID UNTIL ${sqlStringLiteral(String(input.validUntil).trim())}`)
    }
    stmts.push(`CREATE ROLE ${acct} WITH ${opts.join(' ')}`)
    for (const role of input.roles || []) {
      const r = String(role || '').trim()
      if (r) stmts.push(`GRANT ${quoteIdent('kingbase', r)} TO ${acct}`)
    }
    return stmts
  }

  if (kind === 'dm') {
    if (!pwd) throw new Error('达梦 DM8 创建用户需要提供密码')
    const acct = formatAccount('dm', name)
    let sql = `CREATE USER ${acct} IDENTIFIED BY ${quotePassword(pwd, 'dm')}`
    if (input.defaultTablespace && String(input.defaultTablespace).trim()) {
      sql += ` DEFAULT TABLESPACE ${quoteIdent('dm', String(input.defaultTablespace).trim())}`
    }
    if (input.tempTablespace && String(input.tempTablespace).trim()) {
      sql += ` TEMPORARY TABLESPACE ${quoteIdent('dm', String(input.tempTablespace).trim())}`
    }
    if (input.locked) sql += ' ACCOUNT LOCK'
    stmts.push(sql)
    for (const role of input.roles || []) {
      const r = String(role || '').trim()
      if (r) stmts.push(`GRANT ${quoteIdent('dm', r)} TO ${acct}`)
    }
    return stmts
  }

  // XuguDB
  if (!pwd) throw new Error('虚谷 XuguDB 创建用户需要提供密码')
  const acct = formatAccount('xugu', name)
  let sql = `CREATE USER ${acct} IDENTIFIED BY ${quotePassword(pwd, 'xugu')}`
  if (input.locked) sql += ' ACCOUNT LOCK'
  stmts.push(sql)
  for (const role of input.roles || []) {
    const r = String(role || '').trim()
    if (r) stmts.push(`GRANT ${quoteIdent('xugu', r)} TO ${acct}`)
  }
  return stmts
}

/**
 * Build ALTER USER / ALTER ROLE SQL statements.
 * @param {DbKind} kind
 * @param {AlterUserInput} input
 * @returns {string[]}
 */
export function buildAlterUserSql(kind, input) {
  const acct = formatAccount(kind, input.name, input.host)
  /** @type {string[]} */
  const stmts = []

  if (kind === 'mysql') {
    if (input.newPassword !== undefined && input.newPassword !== '') {
      stmts.push(`ALTER USER ${acct} IDENTIFIED BY ${quotePassword(input.newPassword, 'mysql')}`)
    }
    if (input.locked === true) stmts.push(`ALTER USER ${acct} ACCOUNT LOCK`)
    else if (input.locked === false) stmts.push(`ALTER USER ${acct} ACCOUNT UNLOCK`)
    if (input.expirePassword) stmts.push(`ALTER USER ${acct} PASSWORD EXPIRE`)
    return stmts
  }

  if (kind === 'kingbase') {
    /** @type {string[]} */
    const opts = []
    if (input.newPassword !== undefined && input.newPassword !== '') {
      opts.push(`PASSWORD ${quotePassword(input.newPassword, 'kingbase')}`)
    }
    if (input.canLogin === true) opts.push('LOGIN')
    else if (input.canLogin === false) opts.push('NOLOGIN')
    else if (input.locked === true) opts.push('NOLOGIN')
    else if (input.locked === false) opts.push('LOGIN')
    if (input.isSuper === true) opts.push('SUPERUSER')
    else if (input.isSuper === false) opts.push('NOSUPERUSER')
    if (input.connLimit !== undefined) {
      opts.push(`CONNECTION LIMIT ${input.connLimit === null ? -1 : Math.trunc(Number(input.connLimit))}`)
    }
    if (input.validUntil !== undefined) {
      const v = input.validUntil ? String(input.validUntil).trim() : ''
      opts.push(`VALID UNTIL ${v ? sqlStringLiteral(v) : "'infinity'"}`)
    }
    if (opts.length) stmts.push(`ALTER ROLE ${acct} WITH ${opts.join(' ')}`)
    return stmts
  }

  if (kind === 'dm') {
    if (input.newPassword !== undefined && input.newPassword !== '') {
      stmts.push(`ALTER USER ${acct} IDENTIFIED BY ${quotePassword(input.newPassword, 'dm')}`)
    }
    if (input.defaultTablespace && String(input.defaultTablespace).trim()) {
      stmts.push(`ALTER USER ${acct} DEFAULT TABLESPACE ${quoteIdent('dm', String(input.defaultTablespace).trim())}`)
    }
    if (input.locked === true) stmts.push(`ALTER USER ${acct} ACCOUNT LOCK`)
    else if (input.locked === false) stmts.push(`ALTER USER ${acct} ACCOUNT UNLOCK`)
    return stmts
  }

  // XuguDB
  if (input.newPassword !== undefined && input.newPassword !== '') {
    stmts.push(`ALTER USER ${acct} IDENTIFIED BY ${quotePassword(input.newPassword, 'xugu')}`)
  }
  if (input.locked === true) stmts.push(`ALTER USER ${acct} ACCOUNT LOCK`)
  else if (input.locked === false) stmts.push(`ALTER USER ${acct} ACCOUNT UNLOCK`)
  return stmts
}

/**
 * Build DROP USER / DROP ROLE SQL statement.
 * @param {DbKind} kind
 * @param {{ name: string, host?: string, cascade?: boolean }} target
 * @returns {string[]}
 */
export function buildDropUserSql(kind, target) {
  const acct = formatAccount(kind, target.name, target.host)
  if (kind === 'kingbase') return [`DROP ROLE ${acct}`]
  if ((kind === 'dm' || kind === 'xugu') && target.cascade) return [`DROP USER ${acct} CASCADE`]
  return [`DROP USER ${acct}`]
}

/**
 * Build GRANT / REVOKE SQL statements.
 * @param {DbKind} kind
 * @param {GrantRevokeInput} input
 * @returns {string[]}
 */
export function buildGrantRevokeSql(kind, input) {
  const isGrant = input.action !== 'revoke'
  const verb = isGrant ? 'GRANT' : 'REVOKE'
  const prep = isGrant ? 'TO' : 'FROM'
  const acct = formatAccount(kind, input.userName, input.userHost)

  if (input.scope === 'role') {
    const rawRoles = input.privileges?.length ? input.privileges : input.target ? [input.target] : []
    const roleExprs = rawRoles
      .map(r => String(r || '').trim())
      .filter(Boolean)
      .map(r => (kind === 'mysql' ? formatMysqlRole(r) : quoteIdent(kind, r)))
    if (!roleExprs.length) throw new Error('请选择或输入至少一个角色')
    const suffix = isGrant && input.withGrantOption && (kind === 'dm' || kind === 'xugu') ? ' WITH ADMIN OPTION' : ''
    return [`${verb} ${roleExprs.join(', ')} ${prep} ${acct}${suffix}`]
  }

  const privs = (input.privileges || []).map(cleanPrivToken).filter(Boolean)
  if (!privs.length) throw new Error('请选择至少一项权限')

  let targetSql = '*.*'
  if (input.scope === 'global') {
    if (kind === 'mysql') targetSql = '*.*'
    else if (kind === 'dm' || kind === 'xugu') {
      const suffix = isGrant && input.withGrantOption ? ' WITH ADMIN OPTION' : ''
      return [`${verb} ${privs.join(', ')} ${prep} ${acct}${suffix}`]
    } else {
      throw new Error('人大金仓请按数据库、模式或表授予权限')
    }
  } else if (input.scope === 'database') {
    const db = String(input.target || '').trim()
    if (!db) throw new Error('请选择目标数据库')
    targetSql = kind === 'mysql' ? `${quoteIdent('mysql', db)}.*` : `DATABASE ${quoteIdent(kind, db)}`
  } else if (input.scope === 'schema') {
    const sch = String(input.target || '').trim()
    if (!sch) throw new Error('请选择目标模式')
    if (kind === 'mysql') targetSql = `${quoteIdent('mysql', sch)}.*`
    else targetSql = `SCHEMA ${quoteIdent(kind, sch)}`
  } else if (input.scope === 'table') {
    let schema = String(input.targetSchema || '').trim()
    let obj = String(input.targetObject || '').trim()
    if (!obj && input.target) {
      const dot = input.target.indexOf('.')
      if (dot > 0) {
        schema = input.target.slice(0, dot).trim()
        obj = input.target.slice(dot + 1).trim()
      } else {
        obj = input.target.trim()
      }
    }
    if (!obj) throw new Error('请指定目标表名')
    targetSql = qualifyTable(kind, schema || undefined, obj)
  }

  const suffix = isGrant && input.withGrantOption ? ' WITH GRANT OPTION' : ''
  return [`${verb} ${privs.join(', ')} ON ${targetSql} ${prep} ${acct}${suffix}`]
}

// ---------- Live catalog queries ----------

/**
 * List database users / roles on a live connection.
 * @param {DriverConnection} c
 * @param {DbKind} kind
 * @returns {Promise<DbUserSummary[]>}
 */
export async function listUsers(c, kind) {
  if (kind === 'mysql') return listMysqlUsers(c)
  if (kind === 'dm') return listDmUsers(c)
  if (kind === 'kingbase') return listKingbaseUsers(c)
  return listXuguUsers(c)
}

/**
 * Fetch detailed grants, roles, and selectable privileges for a specific user.
 * @param {DriverConnection} c
 * @param {DbKind} kind
 * @param {{ name: string, host?: string }} target
 * @returns {Promise<DbUserDetail>}
 */
export async function getUserDetail(c, kind, target) {
  if (kind === 'mysql') return getMysqlUserDetail(c, target)
  if (kind === 'dm') return getDmUserDetail(c, target.name)
  if (kind === 'kingbase') return getKingbaseUserDetail(c, target.name)
  return getXuguUserDetail(c, target.name)
}

/** @param {DriverConnection} c */
async function listMysqlUsers(c) {
  /** @type {Array<Record<string, any>>} */
  let rows
  try {
    rows = rowsToObjects(
      await c.query(
        `SELECT user, host, account_locked, password_expired, plugin,
                Super_priv, Grant_priv, max_user_connections
           FROM mysql.user
          ORDER BY user, host`,
      ),
    )
  } catch {
    rows = rowsToObjects(
      await c.query('SELECT user, host, plugin, Super_priv, Grant_priv FROM mysql.user ORDER BY user, host'),
    )
  }

  /** @type {Map<string, string[]>} */
  const rolesByUser = new Map()
  try {
    const edges = rowsToObjects(await c.query('SELECT FROM_USER, FROM_HOST, TO_USER, TO_HOST FROM mysql.role_edges'))
    for (const e of edges) {
      const k = `${str(e.to_user)}@${str(e.to_host)}`
      const r = `${str(e.from_user)}@${str(e.from_host)}`
      if (!rolesByUser.has(k)) rolesByUser.set(k, [])
      rolesByUser.get(k)?.push(r)
    }
  } catch {
    // MySQL 5.7 lacks role_edges
  }

  return rows.map(x => {
    const name = str(x.user)
    const host = str(x.host)
    const id = `${name}@${host}`
    const maxConn = num(x.max_user_connections)
    return /** @type {DbUserSummary} */ ({
      id,
      name,
      host,
      locked: x.account_locked !== undefined ? asBool(x.account_locked) : false,
      passwordExpired: x.password_expired !== undefined ? asBool(x.password_expired) : false,
      isSuper: asBool(x.super_priv),
      canLogin: x.account_locked !== undefined ? !asBool(x.account_locked) : true,
      authPlugin: x.plugin ? str(x.plugin) : undefined,
      connLimit: maxConn && maxConn > 0 ? maxConn : null,
      roles: rolesByUser.get(id) || [],
      system: MYSQL_SYSTEM_USERS.has(name),
    })
  })
}

/** @param {DriverConnection} c @param {{ name: string, host?: string }} target */
async function getMysqlUserDetail(c, target) {
  const users = await listMysqlUsers(c)
  const host = target.host || '%'
  const user = users.find(u => u.name === target.name && (u.host || '%') === host) || {
    id: `${target.name}@${host}`,
    name: target.name,
    host,
    system: MYSQL_SYSTEM_USERS.has(target.name),
  }

  /** @type {string[]} */
  let rawStatements = []
  try {
    const acct = formatAccount('mysql', target.name, host)
    const r = await c.query(`SHOW GRANTS FOR ${acct}`)
    rawStatements = r.rows.map(row => str(row[0])).filter(Boolean)
  } catch (err) {
    rawStatements = [`-- 无法读取授权信息：${err instanceof Error ? err.message : String(err)}`]
  }

  const grants = rawStatements.filter(s => !s.startsWith('--')).map(parseMysqlGrantLine)

  /** @type {Set<string>} */
  const availRoles = new Set()
  try {
    const edges = rowsToObjects(await c.query('SELECT DISTINCT FROM_USER, FROM_HOST FROM mysql.role_edges'))
    for (const e of edges) availRoles.add(`${str(e.from_user)}@${str(e.from_host)}`)
  } catch {
    // ignore on MySQL 5.7
  }

  return /** @type {DbUserDetail} */ ({
    user,
    grants,
    rawStatements,
    availableRoles: [...availRoles].sort(),
    availablePrivileges: getAvailablePrivileges('mysql'),
  })
}

/** @param {DriverConnection} c */
async function listDmUsers(c) {
  /** @type {Array<Record<string, any>>} */
  let rows = []
  let hasDba = true
  try {
    rows = rowsToObjects(
      await c.query(
        `SELECT USERNAME, ACCOUNT_STATUS, DEFAULT_TABLESPACE, TEMPORARY_TABLESPACE, EXPIRY_DATE, LOCK_DATE
           FROM DBA_USERS
          ORDER BY USERNAME`,
      ),
    )
  } catch {
    hasDba = false
    rows = rowsToObjects(await c.query('SELECT USERNAME FROM ALL_USERS ORDER BY USERNAME'))
  }

  /** @type {Map<string, string[]>} */
  const rolesMap = new Map()
  if (hasDba) {
    try {
      const rp = rowsToObjects(await c.query('SELECT GRANTEE, GRANTED_ROLE FROM DBA_ROLE_PRIVS ORDER BY GRANTEE, GRANTED_ROLE'))
      for (const r of rp) {
        const g = str(r.grantee)
        if (!rolesMap.has(g)) rolesMap.set(g, [])
        rolesMap.get(g)?.push(str(r.granted_role))
      }
    } catch {
      // ignore
    }
  }

  return rows.map(x => {
    const name = str(x.username)
    const status = str(x.account_status).toUpperCase()
    const roles = rolesMap.get(name) || []
    return /** @type {DbUserSummary} */ ({
      id: name,
      name,
      locked: status.includes('LOCKED'),
      passwordExpired: status.includes('EXPIRED'),
      isSuper: name === 'SYSDBA' || roles.includes('DBA'),
      canLogin: !status.includes('LOCKED'),
      defaultTablespace: x.default_tablespace ? str(x.default_tablespace) : undefined,
      tempTablespace: x.temporary_tablespace ? str(x.temporary_tablespace) : undefined,
      validUntil: x.expiry_date ? str(x.expiry_date) : null,
      roles,
      system: DM_SYSTEM_USERS.has(name.toUpperCase()),
    })
  })
}

/** @param {DriverConnection} c @param {string} name */
async function getDmUserDetail(c, name) {
  const users = await listDmUsers(c)
  const user = users.find(u => u.name === name) || { id: name, name, system: DM_SYSTEM_USERS.has(name.toUpperCase()) }
  /** @type {DbGrantEntry[]} */
  const grants = []
  /** @type {string[]} */
  const rawStatements = []
  const acct = quoteIdent('dm', name)

  try {
    const roles = rowsToObjects(await c.query('SELECT GRANTED_ROLE, ADMIN_OPTION FROM DBA_ROLE_PRIVS WHERE GRANTEE = ? ORDER BY GRANTED_ROLE', [name]))
    for (const r of roles) {
      const roleName = str(r.granted_role)
      const admin = asBool(r.admin_option)
      const stmt = `GRANT ${quoteIdent('dm', roleName)} TO ${acct}${admin ? ' WITH ADMIN OPTION' : ''}`
      rawStatements.push(stmt)
      grants.push({ statement: stmt, scope: 'role', target: roleName, privileges: [roleName], withGrantOption: admin })
    }
  } catch {
    // ignore
  }

  try {
    const sysPrivs = rowsToObjects(await c.query('SELECT PRIVILEGE, ADMIN_OPTION FROM DBA_SYS_PRIVS WHERE GRANTEE = ? ORDER BY PRIVILEGE', [name]))
    for (const p of sysPrivs) {
      const priv = str(p.privilege)
      const admin = asBool(p.admin_option)
      const stmt = `GRANT ${priv} TO ${acct}${admin ? ' WITH ADMIN OPTION' : ''}`
      rawStatements.push(stmt)
      grants.push({ statement: stmt, scope: 'global', target: '*.*', privileges: [priv], withGrantOption: admin })
    }
  } catch {
    // ignore
  }

  try {
    const tabPrivs = rowsToObjects(
      await c.query('SELECT OWNER, TABLE_NAME, PRIVILEGE, GRANTABLE FROM DBA_TAB_PRIVS WHERE GRANTEE = ? ORDER BY OWNER, TABLE_NAME, PRIVILEGE', [name]),
    )
    /** @type {Map<string, { owner: string, table: string, privs: string[], grantable: boolean }>} */
    const grouped = new Map()
    for (const p of tabPrivs) {
      const owner = str(p.owner)
      const table = str(p.table_name)
      const k = `${owner}.${table}`
      if (!grouped.has(k)) grouped.set(k, { owner, table, privs: [], grantable: false })
      const entry = grouped.get(k)
      if (entry) {
        entry.privs.push(str(p.privilege))
        if (asBool(p.grantable)) entry.grantable = true
      }
    }
    for (const entry of grouped.values()) {
      const stmt = `GRANT ${entry.privs.join(', ')} ON ${qualifyTable('dm', entry.owner, entry.table)} TO ${acct}${entry.grantable ? ' WITH GRANT OPTION' : ''}`
      rawStatements.push(stmt)
      grants.push({ statement: stmt, scope: 'table', target: `${entry.owner}.${entry.table}`, privileges: entry.privs, withGrantOption: entry.grantable })
    }
  } catch {
    // ignore
  }

  let availableRoles = DM_FALLBACK_ROLES
  try {
    const r = await c.query('SELECT ROLE FROM DBA_ROLES ORDER BY ROLE')
    if (r.rows.length) availableRoles = r.rows.map(x => str(x[0]))
  } catch {
    // fallback
  }

  /** @type {string[]} */
  let availableTablespaces = []
  try {
    const r = await c.query('SELECT TABLESPACE_NAME FROM DBA_TABLESPACES ORDER BY TABLESPACE_NAME')
    availableTablespaces = r.rows.map(x => str(x[0]))
  } catch {
    availableTablespaces = []
  }

  return /** @type {DbUserDetail} */ ({
    user,
    grants,
    rawStatements,
    availableRoles,
    availablePrivileges: getAvailablePrivileges('dm'),
    availableTablespaces,
  })
}

/** @param {DriverConnection} c */
async function listKingbaseUsers(c) {
  const rows = rowsToObjects(
    await c.query(
      `SELECT r.rolname,
              r.rolsuper,
              r.rolcanlogin,
              r.rolconnlimit,
              r.rolvaliduntil::text AS valid_until,
              (SELECT string_agg(m.rolname, ',' ORDER BY m.rolname)
                 FROM pg_auth_members am
                 JOIN pg_roles m ON m.oid = am.roleid
                WHERE am.member = r.oid) AS roles
         FROM pg_roles r
        ORDER BY r.rolname`,
    ),
  )

  return rows.map(x => {
    const name = str(x.rolname)
    const canLogin = asBool(x.rolcanlogin)
    const connLimit = num(x.rolconnlimit)
    const roles = x.roles ? str(x.roles).split(',').map(s => s.trim()).filter(Boolean) : []
    return /** @type {DbUserSummary} */ ({
      id: name,
      name,
      isSuper: asBool(x.rolsuper),
      canLogin,
      locked: !canLogin,
      connLimit: connLimit != null && connLimit >= 0 ? connLimit : null,
      validUntil: x.valid_until ? str(x.valid_until) : null,
      roles,
      system: KINGBASE_SYSTEM_USERS.has(name) || name.startsWith('pg_'),
    })
  })
}

/** @param {DriverConnection} c @param {string} name */
async function getKingbaseUserDetail(c, name) {
  const users = await listKingbaseUsers(c)
  const user = users.find(u => u.name === name) || { id: name, name, system: KINGBASE_SYSTEM_USERS.has(name) || name.startsWith('pg_') }
  /** @type {DbGrantEntry[]} */
  const grants = []
  /** @type {string[]} */
  const rawStatements = []
  const acct = quoteIdent('kingbase', name)

  // Granted roles
  for (const r of user.roles || []) {
    const stmt = `GRANT ${quoteIdent('kingbase', r)} TO ${acct}`
    rawStatements.push(stmt)
    grants.push({ statement: stmt, scope: 'role', target: r, privileges: [r] })
  }

  // Database privileges via aclexplode
  try {
    const dbPrivs = rowsToObjects(
      await c.query(
        `SELECT d.datname AS target,
                acl.privilege_type AS priv,
                acl.is_grantable AS grantable
           FROM pg_database d
           CROSS JOIN LATERAL aclexplode(d.datacl) acl
          WHERE d.datistemplate = false
            AND pg_get_userbyid(acl.grantee) = $1
          ORDER BY d.datname, acl.privilege_type`,
        [name],
      ),
    )
    const grouped = groupTargetPrivs(dbPrivs)
    for (const g of grouped) {
      const stmt = `GRANT ${g.privs.join(', ')} ON DATABASE ${quoteIdent('kingbase', g.target)} TO ${acct}${g.grantable ? ' WITH GRANT OPTION' : ''}`
      rawStatements.push(stmt)
      grants.push({ statement: stmt, scope: 'database', target: g.target, privileges: g.privs, withGrantOption: g.grantable })
    }
  } catch {
    // ignore
  }

  // Schema privileges via aclexplode
  try {
    const schPrivs = rowsToObjects(
      await c.query(
        `SELECT n.nspname AS target,
                acl.privilege_type AS priv,
                acl.is_grantable AS grantable
           FROM pg_namespace n
           CROSS JOIN LATERAL aclexplode(n.nspacl) acl
          WHERE n.nspname NOT LIKE 'pg_temp_%'
            AND n.nspname NOT LIKE 'pg_toast_temp_%'
            AND pg_get_userbyid(acl.grantee) = $1
          ORDER BY n.nspname, acl.privilege_type`,
        [name],
      ),
    )
    const grouped = groupTargetPrivs(schPrivs)
    for (const g of grouped) {
      const stmt = `GRANT ${g.privs.join(', ')} ON SCHEMA ${quoteIdent('kingbase', g.target)} TO ${acct}${g.grantable ? ' WITH GRANT OPTION' : ''}`
      rawStatements.push(stmt)
      grants.push({ statement: stmt, scope: 'schema', target: g.target, privileges: g.privs, withGrantOption: g.grantable })
    }
  } catch {
    // ignore
  }

  // Table privileges via information_schema
  try {
    const tabPrivs = rowsToObjects(
      await c.query(
        `SELECT table_schema || '.' || table_name AS target,
                privilege_type AS priv,
                is_grantable AS grantable
           FROM information_schema.role_table_grants
          WHERE grantee = $1
          ORDER BY table_schema, table_name, privilege_type`,
        [name],
      ),
    )
    const grouped = groupTargetPrivs(tabPrivs)
    for (const g of grouped) {
      const dot = g.target.indexOf('.')
      const sch = dot > 0 ? g.target.slice(0, dot) : undefined
      const tbl = dot > 0 ? g.target.slice(dot + 1) : g.target
      const stmt = `GRANT ${g.privs.join(', ')} ON ${qualifyTable('kingbase', sch, tbl)} TO ${acct}${g.grantable ? ' WITH GRANT OPTION' : ''}`
      rawStatements.push(stmt)
      grants.push({ statement: stmt, scope: 'table', target: g.target, privileges: g.privs, withGrantOption: g.grantable })
    }
  } catch {
    // ignore
  }

  const availableRoles = users.filter(u => u.name !== name).map(u => u.name)
  return /** @type {DbUserDetail} */ ({
    user,
    grants,
    rawStatements,
    availableRoles,
    availablePrivileges: getAvailablePrivileges('kingbase'),
  })
}

/** @param {Array<Record<string, any>>} rows */
function groupTargetPrivs(rows) {
  /** @type {Map<string, { target: string, privs: string[], grantable: boolean }>} */
  const map = new Map()
  for (const r of rows) {
    const target = str(r.target)
    if (!map.has(target)) map.set(target, { target, privs: [], grantable: false })
    const g = map.get(target)
    if (g) {
      const p = str(r.priv)
      if (!g.privs.includes(p)) g.privs.push(p)
      if (asBool(r.grantable)) g.grantable = true
    }
  }
  return [...map.values()]
}

/** @param {DriverConnection} c */
async function listXuguUsers(c) {
  /** @type {Array<Record<string, any>>} */
  let rows = []
  try {
    rows = rowsToObjects(await c.query('SELECT USERNAME, ACCOUNT_STATUS, DEFAULT_TABLESPACE FROM DBA_USERS ORDER BY USERNAME'))
  } catch {
    try {
      rows = rowsToObjects(await c.query('SELECT USER_NAME AS USERNAME, LOCKED FROM SYS_USERS ORDER BY USER_NAME'))
    } catch {
      rows = rowsToObjects(await c.query('SELECT USERNAME FROM ALL_USERS ORDER BY USERNAME').catch(() => c.query('SELECT USER_NAME AS USERNAME FROM ALL_USERS ORDER BY USER_NAME')))
    }
  }
  return rows.map(x => {
    const name = str(x.username || x.user_name)
    const status = str(x.account_status).toUpperCase()
    const locked = x.locked !== undefined ? asBool(x.locked) : status.includes('LOCKED')
    return /** @type {DbUserSummary} */ ({
      id: name,
      name,
      locked,
      canLogin: !locked,
      isSuper: name.toUpperCase() === 'SYSDBA',
      defaultTablespace: x.default_tablespace ? str(x.default_tablespace) : undefined,
      system: XUGU_SYSTEM_USERS.has(name.toUpperCase()),
    })
  })
}

/** @param {DriverConnection} c @param {string} name */
async function getXuguUserDetail(c, name) {
  const users = await listXuguUsers(c)
  const user = users.find(u => u.name === name) || { id: name, name, system: XUGU_SYSTEM_USERS.has(name.toUpperCase()) }
  /** @type {DbGrantEntry[]} */
  const grants = []
  /** @type {string[]} */
  const rawStatements = []
  const acct = quoteIdent('xugu', name)

  try {
    const roles = rowsToObjects(await c.query('SELECT GRANTED_ROLE FROM DBA_ROLE_PRIVS WHERE GRANTEE = ? ORDER BY GRANTED_ROLE', [name]))
    for (const r of roles) {
      const roleName = str(r.granted_role)
      const stmt = `GRANT ${quoteIdent('xugu', roleName)} TO ${acct}`
      rawStatements.push(stmt)
      grants.push({ statement: stmt, scope: 'role', target: roleName, privileges: [roleName] })
    }
  } catch {
    // ignore
  }

  try {
    const sysPrivs = rowsToObjects(await c.query('SELECT PRIVILEGE FROM DBA_SYS_PRIVS WHERE GRANTEE = ? ORDER BY PRIVILEGE', [name]))
    for (const p of sysPrivs) {
      const priv = str(p.privilege)
      const stmt = `GRANT ${priv} TO ${acct}`
      rawStatements.push(stmt)
      grants.push({ statement: stmt, scope: 'global', target: '*.*', privileges: [priv] })
    }
  } catch {
    // ignore
  }

  try {
    const tabPrivs = rowsToObjects(await c.query('SELECT OWNER, TABLE_NAME, PRIVILEGE FROM DBA_TAB_PRIVS WHERE GRANTEE = ? ORDER BY OWNER, TABLE_NAME, PRIVILEGE', [name]))
    /** @type {Map<string, { target: string, owner: string, table: string, privs: string[] }>} */
    const grouped = new Map()
    for (const p of tabPrivs) {
      const owner = str(p.owner)
      const table = str(p.table_name)
      const key = `${owner}.${table}`
      if (!grouped.has(key)) grouped.set(key, { target: key, owner, table, privs: [] })
      grouped.get(key)?.privs.push(str(p.privilege))
    }
    for (const g of grouped.values()) {
      const stmt = `GRANT ${g.privs.join(', ')} ON ${qualifyTable('xugu', g.owner, g.table)} TO ${acct}`
      rawStatements.push(stmt)
      grants.push({ statement: stmt, scope: 'table', target: g.target, privileges: g.privs })
    }
  } catch {
    // ignore
  }

  return /** @type {DbUserDetail} */ ({
    user,
    grants,
    rawStatements,
    availableRoles: XUGU_FALLBACK_ROLES,
    availablePrivileges: getAvailablePrivileges('xugu'),
  })
}
