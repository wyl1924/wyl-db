/**
 * Shared contracts between the renderer and the Electron main process.
 *
 * The unified metadata model (TableMeta & co.) is the backbone of WYL DB: every dialect reads its
 * catalog into this shape, and the table designer, schema compare, sync scripts and cross-database
 * migration are all built on top of it. Keep it dialect-neutral; dialect-only details go in `extra`.
 */

export type DbKind = 'mysql' | 'dm' | 'kingbase' | 'xugu'

export const DB_KIND_LABEL: Record<DbKind, string> = {
  mysql: 'MySQL',
  dm: '达梦 DM8',
  kingbase: '人大金仓',
  xugu: '虚谷 XuguDB',
}

export const DB_DEFAULT_PORT: Record<DbKind, number> = {
  mysql: 3306,
  dm: 5236,
  kingbase: 54321,
  xugu: 5138,
}

export type EnvKind = 'prod' | 'test' | 'dev'

export interface ConnectionGroup {
  id: string
  name: string
  envKind: EnvKind
}

export interface SshTunnelConfig {
  enabled: boolean
  host: string
  port: number
  username: string
  authMethod: 'password' | 'key'
  privateKeyPath?: string
}

export interface ConnectionProfile {
  id: string
  name: string
  kind: DbKind
  groupId: string
  host: string
  port: number
  username: string
  /** MySQL default database / Kingbase database / XuguDB database (e.g. SYSTEM). DM has no database level. */
  database?: string
  /** Optional path to a user-provided local driver module (e.g. official XuguDB-NodeJS / Xugudbjs package). */
  driverPath?: string
  /** Read-only connections refuse writes in the SQL editor and data grid. */
  readOnly?: boolean
  /** Password is never stored here; it lives in the encrypted vault when rememberPassword is on. */
  rememberPassword?: boolean
  ssh?: SshTunnelConfig
  ssl?: boolean
  /** MySQL 8+ caching_sha2_password over plaintext TCP requires explicit opt-in to retrieve RSA public key. */
  allowPublicKeyRetrieval?: boolean
  createdAt: string
}

/** Runtime facts discovered after connecting. */
export interface ServerInfo {
  kind: DbKind
  version: string
  /** Kingbase: database_mode (pg / oracle / mysql). DM: COMPATIBLE_MODE. */
  compatMode?: string
  /** DM: CASE_SENSITIVE (1/0). Kingbase/MySQL: lower_case_table_names etc. */
  caseSensitive?: boolean
  /** DM: LENGTH_IN_CHAR — VARCHAR(n) counts characters when true, bytes otherwise. */
  lengthInChar?: boolean
  charset?: string
  currentUser?: string
  currentSchema?: string
}

/** Object tree levels, normalised to catalog → schema → object. */
export interface TreeLevels {
  /** MySQL: databases are the top level (catalog === schema). Kingbase: database → schema. DM: schemas only. */
  hasCatalog: boolean
  hasSchema: boolean
  catalogLabel: string
  schemaLabel: string
}

export type ObjectType = 'table' | 'view' | 'function' | 'procedure' | 'trigger' | 'sequence'

export const OBJECT_TYPE_LABEL: Record<ObjectType, string> = {
  table: '表',
  view: '视图',
  function: '函数',
  procedure: '存储过程',
  trigger: '触发器',
  sequence: '序列',
}

export interface ObjectRef {
  catalog?: string
  schema?: string
  name: string
  type: ObjectType
}

export interface ObjectSummary extends ObjectRef {
  comment?: string
  rowsEstimate?: number | null
}

// ---------- Unified metadata model ----------

/** Neutral type descriptor; `raw` keeps the exact source spelling (e.g. "int unsigned", "VARCHAR2(20 CHAR)"). */
export interface ColumnType {
  /** Lower-case base type name in the source dialect, without length/precision. e.g. "varchar", "decimal". */
  name: string
  length?: number | null
  precision?: number | null
  scale?: number | null
  unsigned?: boolean
  /** MySQL ENUM/SET values. */
  values?: string[]
  /** Length semantics for character types when the dialect distinguishes them (DM / Kingbase Oracle mode). */
  lengthUnit?: 'byte' | 'char'
  raw: string
}

export interface ColumnMeta {
  name: string
  ordinal: number
  type: ColumnType
  nullable: boolean
  /** Default expression exactly as stored in the catalog, or null when none. */
  defaultExpr: string | null
  autoIncrement: boolean
  /** Identity/auto-increment seed & step if known. */
  identity?: { start: number; step: number } | null
  comment?: string
  charset?: string
  collation?: string
  /** Generated / computed column expression. */
  generatedExpr?: string | null
}

export interface IndexMeta {
  name: string
  columns: Array<{ name: string; desc?: boolean; prefixLength?: number | null }>
  unique: boolean
  primary: boolean
  /** btree / hash / fulltext / bitmap / gin ... */
  method?: string
}

export interface ForeignKeyMeta {
  name: string
  columns: string[]
  refSchema?: string
  refTable: string
  refColumns: string[]
  onDelete?: string
  onUpdate?: string
}

export interface CheckMeta {
  name: string
  expr: string
}

export interface TableMeta {
  kind: DbKind
  catalog?: string
  schema?: string
  name: string
  comment?: string
  columns: ColumnMeta[]
  primaryKey: { name?: string; columns: string[] } | null
  indexes: IndexMeta[]
  foreignKeys: ForeignKeyMeta[]
  checks: CheckMeta[]
  /** Dialect extras: MySQL engine/charset/collation, DM tablespace, Kingbase tablespace, etc. */
  extra?: Record<string, string | number | boolean | null>
}

// ---------- Query execution ----------

export interface ResultColumn {
  name: string
  /** Driver-reported type name when available. */
  type?: string
}

export interface QueryResult {
  columns: ResultColumn[]
  /** Row values are JSON-safe: bigint/decimal → string, binary → `0x…` hex (truncated), dates → ISO-like strings. */
  rows: Array<Array<string | number | boolean | null>>
  /** Rows affected for DML; null for queries. */
  affected: number | null
  /** True when rows were cut at maxRows. */
  truncated: boolean
  durationMs: number
}

export interface StatementResult extends QueryResult {
  sql: string
  error?: string
}

// ---------- User & Privilege Management ----------

export type GrantScope = 'global' | 'database' | 'schema' | 'table' | 'role'

export interface DbUserSummary {
  /** Stable row key (MySQL: "user@host"; DM/Kingbase/Xugu: username). */
  id: string
  name: string
  /** Host pattern (MySQL only, e.g. '%', 'localhost'). */
  host?: string
  locked?: boolean
  isSuper?: boolean
  canLogin?: boolean
  passwordExpired?: boolean
  authPlugin?: string
  defaultTablespace?: string
  tempTablespace?: string
  connLimit?: number | null
  validUntil?: string | null
  roles?: string[]
  /** True for built-in system accounts to warn before modifying or dropping. */
  system?: boolean
  extra?: Record<string, string | number | boolean | null>
}

export interface DbGrantEntry {
  statement: string
  scope: GrantScope
  target: string
  privileges: string[]
  withGrantOption?: boolean
}

export interface DbUserDetail {
  user: DbUserSummary
  grants: DbGrantEntry[]
  rawStatements: string[]
  availableRoles: string[]
  availablePrivileges: {
    global?: string[]
    database?: string[]
    schema?: string[]
    table?: string[]
  }
  availableTablespaces?: string[]
}

export interface CreateUserInput {
  name: string
  host?: string
  password?: string
  authPlugin?: string
  defaultTablespace?: string
  tempTablespace?: string
  roles?: string[]
  isSuper?: boolean
  canLogin?: boolean
  connLimit?: number | null
  validUntil?: string
  locked?: boolean
}

export interface AlterUserInput {
  name: string
  host?: string
  newPassword?: string
  locked?: boolean
  expirePassword?: boolean
  defaultTablespace?: string
  isSuper?: boolean
  canLogin?: boolean
  connLimit?: number | null
  validUntil?: string | null
}

export interface GrantRevokeInput {
  action: 'grant' | 'revoke'
  userName: string
  userHost?: string
  scope: GrantScope
  /** Database name, schema name, or role name depending on scope. */
  target?: string
  /** For table scope: owning database/schema and table name. */
  targetSchema?: string
  targetObject?: string
  privileges: string[]
  withGrantOption?: boolean
}
