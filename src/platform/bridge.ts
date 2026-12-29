import type {
  AlterUserInput,
  ConnectionGroup,
  ConnectionProfile,
  CreateUserInput,
  DbKind,
  DbUserDetail,
  DbUserSummary,
  GrantRevokeInput,
  ObjectSummary,
  ObjectType,
  QueryResult,
  ServerInfo,
  TableMeta,
  TreeLevels,
} from '../core/types.ts'

export interface WylDesktopApi {
  platform: string
  invoke<T = any>(method: string, params?: Record<string, any>): Promise<T>
  onEvent(listener: (payload: any) => void): () => void
}

declare global {
  interface Window {
    WylDesktop?: WylDesktopApi
  }
}

export interface LiveSessionInfo {
  sessionId: string
  profileId: string
  kind: DbKind
  levels: TreeLevels
  info: ServerInfo
  autoCommit: boolean
  inTransaction: boolean
  activeDatabase: string
  activeSchema: string
}

export interface StoredConnection extends ConnectionProfile {
  hasStoredPassword?: boolean
}

export interface SqlSnippet {
  id: string
  title: string
  kind: DbKind | 'all'
  sql: string
}

export interface HistoryEntry {
  id: string
  profileId: string
  profileName: string
  kind: DbKind
  database: string
  sql: string
  durationMs: number
  rows: number
  ok: boolean
  error?: string
  executedAt: string
}

export interface AppPreferences {
  theme: 'dark' | 'light'
  highContrast: boolean
  pageSize: number
  maxQueryRows: number
  confirmProdWrite: boolean
  editorFontSize: number
}

export interface AppStoreState {
  groups: ConnectionGroup[]
  connections: StoredConnection[]
  favorites: string[]
  snippets: SqlSnippet[]
  history: HistoryEntry[]
  preferences: AppPreferences
  liveSessions: LiveSessionInfo[]
}

export interface ScriptResultItem extends QueryResult {
  sql: string
  startLine: number
  error?: string
}

function api(): WylDesktopApi {
  if (!window.WylDesktop) {
    throw new Error('WylDesktop 桥接不可用，请在 Electron 桌面客户端中运行')
  }
  return window.WylDesktop
}

export const isDesktop = () => typeof window !== 'undefined' && !!window.WylDesktop

export interface DriverOption {
  id: string
  runtime: 'node' | 'jdbc'
  kind: DbKind
  label: string
  jarPath?: string
  available: boolean
  recommended: boolean
  note?: string
}

export const bridge = {
  onEvent: (fn: (payload: any) => void) => (window.WylDesktop ? window.WylDesktop.onEvent(fn) : () => {}),
  platform: () => window.WylDesktop?.platform || 'darwin',
  appInfo: () => api().invoke<{ version: string; platform: string; arch: string; electron: string; node: string }>('app:info'),
  probeDrivers: () => api().invoke<Record<string, { ok: boolean; optional?: boolean; detail: string }>>('app:probeDrivers'),
  listDrivers: () =>
    api().invoke<{ drivers: Record<DbKind, DriverOption[]>; java: { available: boolean; path: string; version: string } }>('app:listDrivers'),
  windowAction: (action: 'minimize' | 'maximize' | 'close') => api().invoke('window:action', { action }),

  loadStore: () => api().invoke<AppStoreState>('store:load'),
  savePreferences: (patch: Partial<AppPreferences>) => api().invoke('store:savePreferences', { patch }),
  saveGroup: (group: ConnectionGroup) => api().invoke('store:saveGroup', { group }),
  toggleFavorite: (connectionId: string) => api().invoke('store:toggleFavorite', { connectionId }),
  saveConnection: (params: {
    profile: Partial<ConnectionProfile>
    password?: string
    sshPassword?: string
    sshPassphrase?: string
  }) => api().invoke<StoredConnection>('store:saveConnection', params),
  deleteConnection: (id: string) => api().invoke('store:deleteConnection', { id }),
  exportConnections: () => api().invoke<{ canceled: boolean; filePath?: string; count?: number }>('store:exportConnections'),
  importConnections: () => api().invoke<{ canceled: boolean; added?: number; skipped?: number }>('store:importConnections'),
  saveSnippet: (snippet: Partial<SqlSnippet>) => api().invoke('store:saveSnippet', { snippet }),
  deleteSnippet: (id: string) => api().invoke('store:deleteSnippet', { id }),
  clearHistory: () => api().invoke('store:clearHistory'),

  testSession: (params: {
    profile: Partial<ConnectionProfile>
    password?: string
    sshPassword?: string
    sshPassphrase?: string
  }) => api().invoke<{ ok: boolean; latencyMs: number; info: ServerInfo }>('session:test', params),
  openSession: (params: {
    profileId: string
    password?: string
    sshPassword?: string
    sshPassphrase?: string
    databaseOverride?: string
  }) => api().invoke<LiveSessionInfo>('session:open', params),
  closeSession: (sessionId: string) => api().invoke('session:close', { sessionId }),
  useContext: (sessionId: string, ctx: { database?: string; schema?: string }) =>
    api().invoke<LiveSessionInfo>('session:use', { sessionId, ...ctx }),
  setAutoCommit: (sessionId: string, enabled: boolean) => api().invoke<LiveSessionInfo>('session:setAutoCommit', { sessionId, enabled }),
  commit: (sessionId: string) => api().invoke<LiveSessionInfo>('session:commit', { sessionId }),
  rollback: (sessionId: string) => api().invoke<LiveSessionInfo>('session:rollback', { sessionId }),

  listCatalogs: (sessionId: string) => api().invoke<string[]>('meta:listCatalogs', { sessionId }),
  listSchemas: (sessionId: string, catalog?: string) => api().invoke<string[]>('meta:listSchemas', { sessionId, catalog }),
  listObjects: (sessionId: string, params: { catalog?: string; schema?: string; type: ObjectType }) =>
    api().invoke<ObjectSummary[]>('meta:listObjects', { sessionId, ...params }),
  readTable: (sessionId: string, params: { catalog?: string; schema?: string; name: string }) =>
    api().invoke<TableMeta>('meta:readTable', { sessionId, ...params }),
  objectDdl: (sessionId: string, params: { catalog?: string; schema?: string; name: string; type: ObjectType }) =>
    api().invoke<string>('meta:objectDdl', { sessionId, ...params }),
  autocompleteSchema: (sessionId: string, params: { catalog?: string; schema?: string }) =>
    api().invoke<{ tables: string[]; views: string[]; columnsByTable: Record<string, string[]> }>('meta:autocompleteSchema', { sessionId, ...params }),

  runScript: (params: {
    sessionId: string
    script: string
    mode?: 'all' | 'current'
    cursorLine?: number
    maxRows?: number
    confirmDangerous?: boolean
  }) =>
    api().invoke<{
      results: ScriptResultItem[]
      blocked: boolean
      requireConfirm?: boolean
      reason?: string
      reasons?: string[]
      sql?: string
      inTransaction?: boolean
    }>('sql:runScript', params),
  cancelQuery: (sessionId: string) => api().invoke('sql:cancel', { sessionId }),
  explain: (sessionId: string, sql: string) => api().invoke<QueryResult>('sql:explain', { sessionId, sql }),

  browseData: (params: { sessionId: string; schema?: string; table: string; offset?: number; limit?: number; where?: string; orderBy?: string }) =>
    api().invoke<QueryResult & { totalRows: number | null; sql: string }>('data:browse', params),
  previewEdits: (params: any) => api().invoke<string[]>('data:previewEdits', params),
  applyEdits: (params: any) => api().invoke<{ applied: number; statements: string[]; inTransaction: boolean }>('data:applyEdits', params),

  previewCreateTable: (table: TableMeta, targetKind: DbKind, targetSchema?: string) =>
    api().invoke<string[]>('ddl:previewCreateTable', { table, targetKind, targetSchema }),
  previewAlterTable: (from: TableMeta, to: TableMeta, targetKind: DbKind, targetSchema?: string) =>
    api().invoke<string[]>('ddl:previewAlterTable', { from, to, targetKind, targetSchema }),
  previewCreateNamespace: (params: { kind: DbKind; name: string; level: 'catalog' | 'schema'; charset?: string; collation?: string }) =>
    api().invoke<string>('ddl:previewCreateNamespace', params),
  previewDropObject: (params: { kind: DbKind; schema?: string; name: string; type: 'catalog' | 'schema' | ObjectType }) =>
    api().invoke<string>('ddl:previewDropObject', params),
  executeDdl: (sessionId: string, statements: string[]) =>
    api().invoke<{ ok: boolean; log: Array<{ sql: string; ok: boolean; durationMs: number }> }>('ddl:execute', { sessionId, statements }),
  truncateTable: (sessionId: string, schema: string | undefined, name: string) =>
    api().invoke<{ ok: boolean; sql: string }>('ddl:truncateTable', { sessionId, schema, name }),

  compareSchemas: (params: {
    srcSessionId: string
    srcCatalog?: string
    srcSchema?: string
    dstSessionId: string
    dstCatalog?: string
    dstSchema?: string
    types?: ObjectType[]
    ignoreCase?: boolean
    ignoreComments?: boolean
  }) => api().invoke<any>('diff:compareSchemas', params),
  buildSyncScript: (params: {
    items: any[]
    selectedKeys: string[]
    dstKind: DbKind
    dstSchema?: string
    crossDialect: boolean
    dstInfo?: ServerInfo | null
    srcInfo?: ServerInfo | null
  }) => api().invoke<{ statements: string[]; script: string; warnings: string[] }>('diff:buildSyncScript', params),
  executeSync: (dstSessionId: string, statements: string[]) =>
    api().invoke<{ logs: Array<{ sql: string; ok: boolean; skipped?: boolean; error?: string; message?: string; durationMs?: number }>; failed: number }>(
      'diff:executeSync',
      { dstSessionId, statements },
    ),

  planMigration: (params: {
    srcSessionId: string
    srcCatalog?: string
    srcSchema?: string
    dstSessionId: string
    dstSchema?: string
    tableNames: string[]
  }) => api().invoke<any[]>('migrate:plan', params),
  runMigration: (params: any) => api().invoke<{ report: any; markdown: string; html: string }>('migrate:run', params),
  cancelJob: (jobId: string) => api().invoke('job:cancel', { jobId }),

  compareTableData: (params: {
    srcSessionId: string
    srcSchema?: string
    srcTable: string
    dstSessionId: string
    dstSchema?: string
    dstTable: string
    pkColumns: string[]
    columns: string[]
    maxRows?: number
  }) => api().invoke<any>('dataCompare:run', params),
  compareDatabaseData: (params: {
    srcSessionId: string
    srcCatalog?: string
    srcSchema?: string
    dstSessionId: string
    dstCatalog?: string
    dstSchema?: string
    tableNames?: string[]
    dstTableOverride?: string
    ignoreCase?: boolean
    maxRows?: number
  }) => api().invoke<any>('dataCompare:runDb', params),

  saveFileDialog: (params: { title: string; defaultPath?: string; filters?: Array<{ name: string; extensions: string[] }> }) =>
    api().invoke<string | null>('dialog:saveFile', params),
  openFileDialog: (params: { title: string; filters?: Array<{ name: string; extensions: string[] }> }) =>
    api().invoke<string | null>('dialog:openFile', params),
  writeText: (filePath: string, content: string) => api().invoke('fs:writeText', { filePath, content }),
  exportRows: (params: {
    filePath: string
    format: 'csv' | 'json' | 'sql' | 'excel'
    columns: string[]
    rows: any[][]
    kind: DbKind
    tableName?: string
    schema?: string
  }) => api().invoke('transfer:exportRows', params),
  exportTableCsv: (params: { sessionId: string; schema?: string; tableName: string; filePath: string }) =>
    api().invoke('transfer:exportTableCsv', params),
  previewCsv: (filePath: string) =>
    api().invoke<{ headers: string[]; rows: string[][]; totalLines: number }>('transfer:previewCsv', { filePath }),
  importCsv: (params: {
    sessionId: string
    schema?: string
    tableName: string
    filePath: string
    hasHeader?: boolean
    mapping: Array<{ csvIndex: number; column: string }>
    emptyAsNull?: boolean
  }) => api().invoke<{ inserted: number; failed: number; errors: string[] }>('transfer:importCsv', params),
  backupExport: (params: any) => api().invoke<{ filePath: string; tableCount: number; rowCount: number }>('backup:export', params),
  backupRestore: (params: { sessionId: string; filePath: string; stopOnError?: boolean }) =>
    api().invoke<{ total: number; ok: number; failed: number; errors: any[]; aborted: boolean }>('backup:restore', params),

  listUsers: (sessionId: string) => api().invoke<DbUserSummary[]>('user:list', { sessionId }),
  getUserDetail: (sessionId: string, params: { name: string; host?: string }) =>
    api().invoke<DbUserDetail>('user:detail', { sessionId, ...params }),
  previewCreateUser: (kind: DbKind, input: CreateUserInput) =>
    api().invoke<{ statements: string[] }>('user:previewCreate', { kind, input }),
  createUser: (sessionId: string, input: CreateUserInput) =>
    api().invoke<{ ok: boolean; statements: string[] }>('user:create', { sessionId, input }),
  previewAlterUser: (kind: DbKind, input: AlterUserInput) =>
    api().invoke<{ statements: string[] }>('user:previewAlter', { kind, input }),
  alterUser: (sessionId: string, input: AlterUserInput) =>
    api().invoke<{ ok: boolean; statements: string[] }>('user:alter', { sessionId, input }),
  previewDropUser: (kind: DbKind, params: { name: string; host?: string; cascade?: boolean }) =>
    api().invoke<{ statements: string[] }>('user:previewDrop', { kind, ...params }),
  dropUser: (sessionId: string, params: { name: string; host?: string; cascade?: boolean }) =>
    api().invoke<{ ok: boolean; statements: string[] }>('user:drop', { sessionId, ...params }),
  previewGrantRevoke: (kind: DbKind, input: GrantRevokeInput) =>
    api().invoke<{ statements: string[] }>('user:previewGrantRevoke', { kind, input }),
  grantRevoke: (sessionId: string, input: GrantRevokeInput) =>
    api().invoke<{ ok: boolean; statements: string[] }>('user:grantRevoke', { sessionId, input }),
}
