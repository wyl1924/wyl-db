// @ts-check
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { errorMessage, withTimeout } from '../values.mjs'

/**
 * Node ↔ Java JDBC sidecar adapter implementing the unified `DriverConnection` interface.
 * Runs `desktop/jdbc/JdbcBridge.class` over UTF-8 newline-delimited JSON on stdin/stdout.
 *
 * @typedef {import('../../../src/core/types.ts').DbKind} DbKind
 * @typedef {import('./index.mjs').DriverConnection} DriverConnection
 * @typedef {import('./index.mjs').ConnectOptions} ConnectOptions
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * Resolve directory containing compiled `JdbcBridge*.class` files.
 * External `java -cp` CANNOT read inside an Electron `app.asar` archive, so packaged builds
 * place compiled classes under `process.resourcesPath/jdbc`.
 */
export function resolveJdbcClassDir() {
  if (process.resourcesPath) {
    const prodDir = path.join(process.resourcesPath, 'jdbc')
    if (existsSync(path.join(prodDir, 'JdbcBridge.class'))) return prodDir
  }
  const devDir = path.resolve(__dirname, '..', '..', 'jdbc')
  if (!devDir.includes('app.asar') && existsSync(path.join(devDir, 'JdbcBridge.class'))) return devDir
  return devDir
}

/** Known default JDBC driver class names (JdbcBridge also auto-reads META-INF/services/java.sql.Driver). */
export const DEFAULT_JDBC_CLASSES = /** @type {Record<DbKind, string>} */ ({
  mysql: 'com.mysql.cj.jdbc.Driver',
  dm: 'dm.jdbc.driver.DmDriver',
  kingbase: 'com.kingbase8.Driver',
  xugu: 'com.xugu.cloudjdbc.Driver',
})

/** @type {string | null | undefined} */
let cachedJavaBin

/** Find the best available `java` executable (prefers JAVA_HOME / macOS Corretto / PATH). */
export function resolveJavaBinary() {
  if (cachedJavaBin !== undefined) return cachedJavaBin
  /** @type {string[]} */
  const candidates = []
  if (process.env.JAVA_HOME) candidates.push(path.join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'))
  if (process.platform === 'darwin') {
    try {
      const jh = execFileSync('/usr/libexec/java_home', [], { encoding: 'utf8', timeout: 2000 }).trim()
      if (jh) candidates.push(path.join(jh, 'bin', 'java'))
    } catch {
      // fall through
    }
  }
  candidates.push('java')

  for (const bin of candidates) {
    if (bin !== 'java' && !existsSync(bin)) continue
    try {
      execFileSync(bin, ['-version'], { stdio: 'ignore', timeout: 3000 })
      cachedJavaBin = bin
      return bin
    } catch {
      // try next
    }
  }
  cachedJavaBin = null
  return null
}

/** @returns {string} */
export function resolveJavaVersion() {
  const bin = resolveJavaBinary()
  if (!bin) return ''
  try {
    const res = spawnSync(bin, ['-version'], { encoding: 'utf8', timeout: 3000 })
    const text = `${res.stdout || ''}\n${res.stderr || ''}`.trim()
    return (text.split('\n')[0] || 'Java').trim()
  } catch {
    return 'Java'
  }
}

/**
 * Build a dialect-accurate JDBC URL.
 * @param {ConnectOptions} o
 */
export function buildJdbcUrl(o) {
  const host = o.host
  const port = Number(o.port)
  const db = o.database || ''
  switch (o.kind) {
    case 'mysql': {
      const qs = new URLSearchParams({
        useUnicode: 'true',
        characterEncoding: 'UTF-8',
        serverTimezone: 'Asia/Shanghai',
        useSSL: o.ssl ? 'true' : 'false',
        allowPublicKeyRetrieval: o.allowPublicKeyRetrieval ? 'true' : 'false',
      })
      return `jdbc:mysql://${host}:${port}/${encodeURIComponent(db)}?${qs.toString()}`
    }
    case 'dm':
      return `jdbc:dm://${host}:${port}`
    case 'kingbase':
      return `jdbc:kingbase8://${host}:${port}/${encodeURIComponent(db || 'kingbase')}`
    case 'xugu':
      return `jdbc:xugu://${host}:${port}/${encodeURIComponent(db || 'SYSTEM')}`
    default:
      throw new Error(`不支持的 JDBC 数据库类型：${String(o.kind)}`)
  }
}

/** Spawn a `JdbcBridge` worker process with JSON-lines RPC. */
function spawnBridge() {
  const javaBin = resolveJavaBinary()
  if (!javaBin) {
    throw new Error('未检测到 Java 运行环境（JRE/JDK 8+），无法启动 JDBC 驱动桥接。请先安装 Java 或改用 Node 原生驱动。')
  }
  const classDir = resolveJdbcClassDir()
  const classFile = path.join(classDir, 'JdbcBridge.class')
  if (!existsSync(classFile)) {
    throw new Error(`缺少已编译的 JDBC 桥接字节码：${classFile}（请先运行 npm run build:jdbc）`)
  }

  const proc = spawn(javaBin, ['-Dfile.encoding=UTF-8', '-cp', classDir, 'JdbcBridge'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let nextId = 1
  /** @type {Map<number, { resolve: (v: any) => void, reject: (e: Error) => void }>} */
  const pending = new Map()
  /** @type {Array<(msg: string) => void>} */
  const errorListeners = []
  let closed = false

  const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity })
  rl.on('line', line => {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    const cb = pending.get(msg.id)
    if (!cb) return
    pending.delete(msg.id)
    if (msg.ok) cb.resolve(msg.result)
    else {
      const err = new Error(`${msg.code ? `[${msg.code}] ` : ''}${msg.error || 'JDBC 错误'}`);
      /** @type {any} */ (err).code = msg.code
      cb.reject(err)
    }
  })

  proc.stderr.on('data', chunk => {
    const text = String(chunk).trim()
    if (text) for (const cb of errorListeners) cb(text)
  })
  proc.on('exit', code => {
    closed = true
    const err = new Error(`JDBC 桥接进程已退出（code=${code}）`)
    for (const cb of pending.values()) cb.reject(err)
    pending.clear()
  })

  /** @param {Record<string, any>} payload @param {number} [timeoutMs] */
  function call(payload, timeoutMs = 60000) {
    if (closed) return Promise.reject(new Error('JDBC 桥接进程已关闭'))
    const id = nextId++
    return withTimeout(
      new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        proc.stdin.write(JSON.stringify({ ...payload, id }) + '\n')
      }),
      timeoutMs,
      `JDBC ${payload.cmd}`,
    )
  }

  return {
    call,
    onError: (/** @type {(msg: string) => void} */ cb) => errorListeners.push(cb),
    async kill() {
      if (closed) return
      try {
        await call({ cmd: 'close' }, 2000)
      } catch {
        // ignore
      }
      if (!closed) {
        closed = true
        proc.kill()
      }
    },
  }
}

/**
 * Probe whether a JDBC JAR loads cleanly inside `JdbcBridge` without connecting to any DB.
 * @param {string} jarPath
 * @param {string} [driverClass]
 */
export async function probeJdbcJar(jarPath, driverClass = '') {
  const rpc = spawnBridge()
  try {
    return await rpc.call({ cmd: 'probe', jar: jarPath, driverClass }, 10000)
  } finally {
    await rpc.kill()
  }
}

/**
 * Connect via Java JDBC sidecar using a specified JAR file.
 * @param {ConnectOptions & { jarPath: string, driverClass?: string }} o
 * @returns {Promise<DriverConnection>}
 */
export async function connectJdbc(o) {
  const rpc = spawnBridge()
  const url = buildJdbcUrl(o)
  try {
    await rpc.call(
      {
        cmd: 'connect',
        jar: o.jarPath,
        driverClass: o.driverClass || DEFAULT_JDBC_CLASSES[o.kind] || '',
        url,
        user: o.username,
        password: o.password,
        timeoutSec: Math.max(1, Math.round((o.timeoutMs ?? 10000) / 1000)),
      },
      (o.timeoutMs ?? 10000) + 10000,
    )
  } catch (err) {
    await rpc.kill()
    throw new Error(errorMessage(err))
  }

  return {
    kind: o.kind,
    async query(sql, params = [], opts = {}) {
      const res = await rpc.call(
        {
          cmd: 'query',
          sql,
          params,
          maxRows: opts.maxRows ?? 100000,
          autoCommit: opts.autoCommit,
          raw: !!opts.raw,
        },
        120000,
      )
      // Decode base64-tagged binary values back into Buffer in raw mode (lossless migration/backup)
      const rows = opts.raw
        ? (res.rows || []).map((/** @type {any[]} */ r) =>
            r.map(v => (v && typeof v === 'object' && typeof v.__wyl_b64__ === 'string' ? Buffer.from(v.__wyl_b64__, 'base64') : v)),
          )
        : res.rows || []
      return {
        columns: res.columns || [],
        rows,
        affected: res.affected ?? null,
        truncated: !!res.truncated,
        durationMs: Number(res.durationMs) || 0,
      }
    },
    async cancel() {
      await rpc.call({ cmd: 'cancel' }, 3000).catch(() => {})
    },
    async close() {
      await rpc.kill()
    },
    onError(cb) {
      rpc.onError(cb)
    },
  }
}
