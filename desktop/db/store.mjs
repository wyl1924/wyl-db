// @ts-check
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

/**
 * Simple atomic JSON persistence inside Electron userData directory.
 * Passwords NEVER enter these files — they live in vault.mjs.
 */

const DEFAULT_GROUPS = [
  { id: 'prod', name: '生产环境', envKind: 'prod' },
  { id: 'test', name: '测试环境', envKind: 'test' },
  { id: 'dev', name: '开发环境', envKind: 'dev' },
]

const DEFAULT_SNIPPETS = [
  {
    id: 'snip-mysql-size',
    title: 'MySQL 查看库表容量排行',
    kind: 'mysql',
    sql: "SELECT TABLE_NAME AS tbl, TABLE_ROWS AS rows_est,\n       ROUND((DATA_LENGTH + INDEX_LENGTH) / 1024 / 1024, 2) AS size_mb\nFROM information_schema.TABLES\nWHERE TABLE_SCHEMA = DATABASE()\nORDER BY size_mb DESC\nLIMIT 30;",
  },
  {
    id: 'snip-dm-params',
    title: '达梦查看大小写与长度语义',
    kind: 'dm',
    sql: "SELECT SF_GET_CASE_SENSITIVE_FLAG() AS case_sensitive,\n       SF_GET_UNICODE_FLAG() AS unicode_flag;\nSELECT PARA_NAME, PARA_VALUE FROM V$DM_INI\nWHERE PARA_NAME IN ('LENGTH_IN_CHAR','COMPATIBLE_MODE');",
  },
  {
    id: 'snip-kb-mode',
    title: '金仓查看版本与兼容模式',
    kind: 'kingbase',
    sql: "SELECT version(), current_database(), current_schema();\nSHOW database_mode;\nSELECT schemaname, tablename FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema') ORDER BY 1,2 LIMIT 50;",
  },
  {
    id: 'snip-xugu-meta',
    title: '虚谷查看库、模式与用户表',
    kind: 'xugu',
    sql: "SELECT VERSION();\nSELECT DB_NAME, CHAR_SET FROM ALL_DATABASES ORDER BY DB_NAME;\nSELECT SCHEMA_NAME FROM ALL_SCHEMAS ORDER BY SCHEMA_NAME;\nSELECT TABLE_NAME, TABLE_TYPE FROM ALL_TABLES LIMIT 50;",
  },
  {
    id: 'snip-mysql-process',
    title: 'MySQL 查看活跃会话与锁',
    kind: 'mysql',
    sql: "SELECT ID, USER, HOST, DB, COMMAND, TIME, STATE, LEFT(INFO, 120) AS sql_head\nFROM information_schema.PROCESSLIST\nWHERE COMMAND <> 'Sleep'\nORDER BY TIME DESC;",
  },
]

const DEFAULT_STATE = {
  groups: DEFAULT_GROUPS,
  connections: [],
  favorites: [],
  snippets: DEFAULT_SNIPPETS,
  history: [],
  preferences: {
    theme: 'dark',
    highContrast: false,
    pageSize: 200,
    maxQueryRows: 50000,
    confirmProdWrite: true,
    editorFontSize: 13,
  },
}

/** @param {string} dataDir */
export function createAppStore(dataDir) {
  const filePath = path.join(dataDir, 'wyl-db-store.json')
  /** @type {any} */
  let cache = null

  async function ensureDir() {
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
  }

  async function load() {
    if (cache) return cache
    try {
      const raw = JSON.parse(await readFile(filePath, 'utf8'))
      cache = {
        groups: Array.isArray(raw.groups) && raw.groups.length ? raw.groups : [...DEFAULT_GROUPS],
        connections: Array.isArray(raw.connections) ? raw.connections : [],
        favorites: Array.isArray(raw.favorites) ? raw.favorites : [],
        snippets: Array.isArray(raw.snippets) ? raw.snippets : [...DEFAULT_SNIPPETS],
        history: Array.isArray(raw.history) ? raw.history : [],
        preferences: { ...DEFAULT_STATE.preferences, ...(raw.preferences || {}) },
      }
    } catch {
      cache = structuredClone(DEFAULT_STATE)
    }
    return cache
  }

  async function save(/** @type {any} */ next) {
    await ensureDir()
    cache = next
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, JSON.stringify(next, null, 2), { mode: 0o600 })
    await rename(tmp, filePath)
    return cache
  }

  return {
    load,
    async update(/** @type {(state: any) => any} */ fn) {
      const cur = await load()
      const next = fn(structuredClone(cur))
      return save(next)
    },
    async appendHistory(/** @type {any} */ entry) {
      const cur = await load()
      const list = [entry, ...(cur.history || [])].slice(0, 500)
      return save({ ...cur, history: list })
    },
  }
}

/**
 * Strip passwords and secrets from exported connection JSON.
 * @param {any[]} connections
 * @param {any[]} groups
 */
export function exportSanitizedConnections(connections, groups) {
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    groups: groups.map(g => ({ id: g.id, name: g.name, envKind: g.envKind })),
    connections: connections.map(c => ({
      id: c.id,
      name: c.name,
      kind: c.kind,
      groupId: c.groupId,
      host: c.host,
      port: c.port,
      username: c.username,
      database: c.database || '',
      driverPath: c.driverPath || '',
      readOnly: !!c.readOnly,
      ssl: !!c.ssl,
      allowPublicKeyRetrieval: !!c.allowPublicKeyRetrieval,
      ssh: c.ssh
        ? {
            enabled: !!c.ssh.enabled,
            host: c.ssh.host || '',
            port: Number(c.ssh.port) || 22,
            username: c.ssh.username || '',
            authMethod: c.ssh.authMethod === 'key' ? 'key' : 'password',
            privateKeyPath: c.ssh.privateKeyPath || '',
          }
        : undefined,
    })),
  }
}
