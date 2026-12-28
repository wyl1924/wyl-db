// @ts-check
import { readFile } from 'node:fs/promises'
import net from 'node:net'
import { createRequire } from 'node:module'
import { errorMessage } from './values.mjs'

const require = createRequire(import.meta.url)

/**
 * Open a local loopback TCP forward through an SSH bastion for database connections.
 * Returns `{ host, port, close }` so callers simply point the DB driver at `127.0.0.1:<port>`.
 *
 * @param {{
 *   sshHost: string,
 *   sshPort: number,
 *   sshUsername: string,
 *   authMethod: 'password' | 'key',
 *   sshPassword?: string,
 *   privateKeyPath?: string,
 *   passphrase?: string,
 *   targetHost: string,
 *   targetPort: number,
 *   timeoutMs?: number,
 * }} opts
 * @returns {Promise<{ host: string, port: number, close: () => Promise<void> }>}
 */
export async function openSshTunnel(opts) {
  let Client
  try {
    ;({ Client } = require('ssh2'))
  } catch (err) {
    throw new Error(`SSH 隧道依赖 ssh2 加载失败：${errorMessage(err)}`)
  }

  /** @type {Record<string, any>} */
  const sshCfg = {
    host: opts.sshHost,
    port: Number(opts.sshPort) || 22,
    username: opts.sshUsername,
    readyTimeout: opts.timeoutMs ?? 12000,
    keepaliveInterval: 15000,
  }
  if (opts.authMethod === 'key') {
    if (!opts.privateKeyPath) throw new Error('SSH 私钥路径不能为空')
    sshCfg.privateKey = await readFile(opts.privateKeyPath)
    if (opts.passphrase) sshCfg.passphrase = opts.passphrase
  } else {
    sshCfg.password = opts.sshPassword ?? ''
  }

  const client = new Client()
  await new Promise((resolve, reject) => {
    const onErr = (/** @type {unknown} */ err) => reject(new Error(`SSH 隧道连接失败：${errorMessage(err)}`))
    client.once('ready', () => {
      client.off('error', onErr)
      resolve(undefined)
    })
    client.once('error', onErr)
    client.connect(sshCfg)
  })

  /** @type {Set<net.Socket>} */
  const sockets = new Set()
  const server = net.createServer(sock => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
    client.forwardOut(
      sock.remoteAddress || '127.0.0.1',
      sock.remotePort || 0,
      opts.targetHost,
      opts.targetPort,
      (/** @type {Error | undefined} */ err, /** @type {any} */ stream) => {
        if (err) {
          sock.destroy(err)
          return
        }
        sock.pipe(stream)
        stream.pipe(sock)
        sock.on('error', () => stream.end())
        stream.on('error', () => sock.destroy())
        sock.on('close', () => stream.end())
        stream.on('close', () => sock.end())
      },
    )
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(undefined))
  })
  const addr = server.address()
  const localPort = typeof addr === 'object' && addr ? addr.port : 0

  let closed = false
  return {
    host: '127.0.0.1',
    port: localPort,
    async close() {
      if (closed) return
      closed = true
      for (const s of sockets) s.destroy()
      await new Promise(resolve => server.close(() => resolve(undefined)))
      try {
        client.end()
      } catch {
        // ignore
      }
    },
  }
}
