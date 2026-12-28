// @ts-check
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveJavaBinary, resolveJavaVersion } from './jdbc.mjs'
import { tryLoadXuguDriver } from './xugu.mjs'

/**
 * Discovers all usable Node.js and JDBC drivers bundled with WYL DB (under `drivers/<kind>/`)
 * so the connection modal can present a clean dropdown selector when multiple drivers exist.
 *
 * @typedef {import('../../../src/core/types.ts').DbKind} DbKind
 *
 * @typedef {Object} DriverOption
 * @property {string} id           Stable key stored in profile.driverPath (e.g. "node:mysql2", "jdbc:xugu-jdbc-12.3.9.jar")
 * @property {'node' | 'jdbc'} runtime
 * @property {DbKind} kind
 * @property {string} label        Human-readable label for the dropdown
 * @property {string} [jarPath]    Absolute path when runtime === 'jdbc'
 * @property {boolean} available
 * @property {boolean} recommended
 * @property {string} [note]
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/** Locate the bundled `drivers/` directory in both dev and packaged Electron apps. */
export function driversRootDir() {
  if (process.resourcesPath) {
    const prodDir = path.join(process.resourcesPath, 'drivers')
    if (existsSync(prodDir)) return prodDir
  }
  const devDir = path.resolve(__dirname, '..', '..', '..', 'drivers')
  if (!devDir.includes('app.asar') && existsSync(devDir)) return devDir
  return devDir
}

/** Natural descending version sort so newest JARs appear first (e.g. 12.3.9 before 12.3.7). */
function compareFileDesc(/** @type {string} */ a, /** @type {string} */ b) {
  return b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' })
}

/**
 * Scan bundled JDBC JAR files for a given DB kind.
 * @param {DbKind} kind
 * @returns {DriverOption[]}
 */
function listBundledJars(kind, javaAvailable) {
  const dir = path.join(driversRootDir(), kind)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(f => f.toLowerCase().endsWith('.jar'))
    .sort(compareFileDesc)
    .map(file => ({
      id: `jdbc:${file}`,
      runtime: 'jdbc',
      kind,
      label: `JDBC · ${file}`,
      jarPath: path.join(dir, file),
      available: javaAvailable,
      recommended: false,
      note: javaAvailable ? undefined : '需安装 Java 运行环境（JRE 8+）',
    }))
}

/**
 * List available driver options for every supported database kind.
 * @returns {Record<DbKind, DriverOption[]>}
 */
export function listAllDrivers() {
  const javaAvailable = !!resolveJavaBinary()
  /** @type {Record<DbKind, DriverOption[]>} */
  const out = { mysql: [], dm: [], kingbase: [], xugu: [] }

  // MySQL: mysql2 (default Node) + bundled mysql-connector-j JARs
  out.mysql.push({
    id: 'node:mysql2',
    runtime: 'node',
    kind: 'mysql',
    label: 'Node · mysql2（内置，推荐）',
    available: true,
    recommended: true,
  })
  out.mysql.push(...listBundledJars('mysql', javaAvailable))

  // Dameng DM8: dmdb (default Node) + bundled DmJdbcDriver18 JARs
  out.dm.push({
    id: 'node:dmdb',
    runtime: 'node',
    kind: 'dm',
    label: 'Node · dmdb 官方驱动（内置，推荐）',
    available: true,
    recommended: true,
  })
  out.dm.push(...listBundledJars('dm', javaAvailable))

  // KingbaseES: pg (default Node) + bundled kingbase8 JARs
  out.kingbase.push({
    id: 'node:pg',
    runtime: 'node',
    kind: 'kingbase',
    label: 'Node · pg 协议驱动（内置，推荐）',
    available: true,
    recommended: true,
  })
  out.kingbase.push(...listBundledJars('kingbase', javaAvailable))

  // XuguDB: bundled xugu-jdbc JARs (recommended default!) + optional local XuguDB-NodeJS if present
  const xuguJars = listBundledJars('xugu', javaAvailable)
  if (xuguJars.length) {
    xuguJars[0].recommended = true
    xuguJars[0].label = `${xuguJars[0].label}（推荐）`
  }
  out.xugu.push(...xuguJars)
  const localNodeXugu = tryLoadXuguDriver()
  if (localNodeXugu) {
    out.xugu.push({
      id: `node:${localNodeXugu.source}`,
      runtime: 'node',
      kind: 'xugu',
      label: `Node · ${localNodeXugu.source}`,
      available: true,
      recommended: !xuguJars.length,
    })
  }
  return out
}

/**
 * Resolve a profile's selected driver (`driverPath` holds either a registry id like `jdbc:xugu-jdbc-12.3.9.jar`,
 * `node:mysql2`, or an absolute custom `.jar` / `.js` path).
 * @param {DbKind} kind
 * @param {string | undefined} selected
 * @returns {{ mode: 'node' | 'jdbc', jarPath?: string, nodePath?: string }}
 */
export function resolveDriverSelection(kind, selected) {
  const all = listAllDrivers()[kind] || []
  const trimmed = (selected || '').trim()

  if (!trimmed) {
    const rec = all.find(d => d.recommended && d.available) || all.find(d => d.available)
    if (rec?.runtime === 'jdbc' && rec.jarPath) return { mode: 'jdbc', jarPath: rec.jarPath }
    return { mode: 'node' }
  }

  const matched = all.find(d => d.id === trimmed)
  if (matched) {
    if (matched.runtime === 'jdbc' && matched.jarPath) return { mode: 'jdbc', jarPath: matched.jarPath }
    return { mode: 'node' }
  }

  // Explicit custom filesystem path
  if (trimmed.toLowerCase().endsWith('.jar')) {
    return { mode: 'jdbc', jarPath: trimmed }
  }
  return { mode: 'node', nodePath: trimmed }
}

export function getJavaSummary() {
  const bin = resolveJavaBinary()
  return { available: !!bin, path: bin || '', version: bin ? resolveJavaVersion() : '' }
}
