// @ts-check
import { dmDialect } from './dm.mjs'
import { kingbaseDialect } from './kingbase.mjs'
import { mysqlDialect } from './mysql.mjs'
import { xuguDialect } from './xugu.mjs'

/**
 * @typedef {import('../../../src/core/types.ts').DbKind} DbKind
 * @typedef {import('../../../src/core/types.ts').ServerInfo} ServerInfo
 * @typedef {import('../../../src/core/types.ts').TreeLevels} TreeLevels
 * @typedef {import('../../../src/core/types.ts').ObjectType} ObjectType
 * @typedef {import('../../../src/core/types.ts').ObjectSummary} ObjectSummary
 * @typedef {import('../../../src/core/types.ts').TableMeta} TableMeta
 * @typedef {import('../drivers/index.mjs').DriverConnection} DriverConnection
 *
 * @typedef {Object} ObjectLocate
 * @property {string} [catalog]
 * @property {string} [schema]
 * @property {string} name
 * @property {ObjectType} type
 *
 * @typedef {Object} Dialect
 * @property {DbKind} kind
 * @property {TreeLevels} levels
 * @property {(name: string) => string} quoteIdent
 * @property {(c: DriverConnection) => Promise<ServerInfo>} serverInfo
 * @property {(c: DriverConnection) => Promise<string[]>} listCatalogs
 * @property {(c: DriverConnection, catalog?: string) => Promise<string[]>} listSchemas
 * @property {(c: DriverConnection, target: { catalog?: string, schema?: string, type: ObjectType }) => Promise<ObjectSummary[]>} listObjects
 * @property {(c: DriverConnection, target: { catalog?: string, schema?: string, name: string }) => Promise<TableMeta>} readTable
 * @property {(c: DriverConnection, target: ObjectLocate) => Promise<string>} objectDdl
 */

/** @type {Record<DbKind, Dialect>} */
export const DIALECTS = {
  mysql: mysqlDialect,
  dm: dmDialect,
  kingbase: kingbaseDialect,
  xugu: xuguDialect,
}

/** @param {DbKind} kind @returns {Dialect} */
export function getDialect(kind) {
  const d = DIALECTS[kind]
  if (!d) throw new Error(`未知数据库方言：${String(kind)}`)
  return d
}

/** @param {DbKind} kind @param {string} name */
export function quoteIdent(kind, name) {
  return getDialect(kind).quoteIdent(name)
}

/** @param {DbKind} kind @param {string | undefined} schema @param {string} name */
export function qualifyTable(kind, schema, name) {
  const q = quoteIdent(kind, name)
  if (!schema) return q
  return `${quoteIdent(kind, schema)}.${q}`
}
