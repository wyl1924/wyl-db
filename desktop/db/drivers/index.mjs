// @ts-check
import { connectDm } from './dm.mjs'
import { connectJdbc, probeJdbcJar } from './jdbc.mjs'
import { connectKingbase } from './kingbase.mjs'
import { connectMysql } from './mysql.mjs'
import { getJavaSummary, listAllDrivers, resolveDriverSelection } from './registry.mjs'
import { connectXugu, tryLoadXuguDriver } from './xugu.mjs'

/**
 * @typedef {import('../../../src/core/types.ts').DbKind} DbKind
 * @typedef {import('../../../src/core/types.ts').QueryResult} QueryResult
 *
 * @typedef {Object} ConnectOptions
 * @property {DbKind} kind
 * @property {string} host
 * @property {number} port
 * @property {string} username
 * @property {string} password
 * @property {string} [database]
 * @property {string} [driverPath]
 * @property {boolean} [ssl]
 * @property {boolean} [allowPublicKeyRetrieval]
 * @property {number} [timeoutMs]
 *
 * @typedef {Object} DriverConnection
 * @property {DbKind} kind
 * @property {(sql: string, params?: unknown[], opts?: { maxRows?: number, autoCommit?: boolean, raw?: boolean }) => Promise<QueryResult>} query
 * @property {() => Promise<void>} cancel
 * @property {() => Promise<void>} close
 * @property {(cb: (msg: string) => void) => void} onError
 */

/** @param {ConnectOptions} opts @returns {Promise<DriverConnection>} */
export async function connectDriver(opts) {
  const chosen = resolveDriverSelection(opts.kind, opts.driverPath)
  if (chosen.mode === 'jdbc' && chosen.jarPath) {
    return connectJdbc({ ...opts, jarPath: chosen.jarPath })
  }
  switch (opts.kind) {
    case 'mysql':
      return connectMysql(opts)
    case 'dm':
      return connectDm(opts)
    case 'kingbase':
      return connectKingbase(opts)
    case 'xugu':
      return connectXugu({ ...opts, driverPath: chosen.nodePath ?? opts.driverPath })
    default:
      throw new Error(`不支持的数据库类型：${String(opts.kind)}`)
  }
}

/** Check whether each driver package & JDBC sidecar is resolvable in the current runtime. */
export async function probeDriverPackages() {
  /** @type {Record<string, { ok: boolean, optional?: boolean, detail: string }>} */
  const report = {}
  for (const [name, load] of /** @type {Array<[string, () => Promise<any>]>} */ ([
    ['mysql2', async () => import('mysql2/promise')],
    ['pg', async () => import('pg')],
    ['dmdb', async () => (await import('./dm.mjs')).loadDmdb()],
  ])) {
    try {
      const mod = await load()
      report[name] = { ok: !!mod, detail: 'Node 原生驱动加载成功' }
    } catch (err) {
      report[name] = { ok: false, detail: err instanceof Error ? err.message : String(err) }
    }
  }

  const java = getJavaSummary()
  report['java-jdbc'] = java.available
    ? { ok: true, optional: true, detail: `已检测到 ${java.version}` }
    : { ok: false, optional: true, detail: '未检测到 Java 运行环境，JDBC 驱动不可用' }

  const catalog = listAllDrivers()
  for (const [kind, options] of Object.entries(catalog)) {
    const jars = options.filter(o => o.runtime === 'jdbc' && o.jarPath)
    if (!jars.length) continue
    const newest = jars[0]
    if (java.available && newest.jarPath) {
      try {
        const res = await probeJdbcJar(newest.jarPath)
        report[`jdbc:${kind}`] = {
          ok: true,
          optional: true,
          detail: `共 ${jars.length} 个版本 · 默认 ${newest.id.replace('jdbc:', '')}（${res.driverClass}）`,
        }
      } catch (err) {
        report[`jdbc:${kind}`] = {
          ok: false,
          optional: true,
          detail: `${newest.id} 加载失败：${err instanceof Error ? err.message : String(err)}`,
        }
      }
    } else {
      report[`jdbc:${kind}`] = {
        ok: false,
        optional: true,
        detail: `已内置 ${jars.length} 个 JAR，需先安装 Java 8+`,
      }
    }
  }

  const xgNode = tryLoadXuguDriver()
  if (xgNode) {
    report['node:xugu'] = { ok: true, optional: true, detail: `已检测到虚谷 Node 驱动（${xgNode.source}）` }
  }
  return report
}
