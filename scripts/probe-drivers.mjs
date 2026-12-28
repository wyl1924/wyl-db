#!/usr/bin/env node
// M0 driver probe: verifies mysql2, pg, and dmdb load inside Node AND Electron's Node runtime,
// and optionally tests live connectivity via env vars:
//   MYSQL_URL=mysql://root:wyl_dev_password@127.0.0.1:13306/wyl_test
//   DM_HOST=127.0.0.1 DM_PORT=15236 DM_USER=SYSDBA DM_PASS=Wyl_dm_2026
//   KB_HOST=127.0.0.1 KB_PORT=54321 KB_USER=system KB_PASS=Wyl_kb_2026 KB_DB=test
import { connectDriver, probeDriverPackages } from '../desktop/db/drivers/index.mjs'
import { getDialect } from '../desktop/db/dialects/index.mjs'

console.log(`Runtime: node ${process.version} (electron: ${process.versions.electron || 'no'}) arch=${process.arch} platform=${process.platform}`)
const pkg = await probeDriverPackages()
console.log('\nDriver package load check:')
let loadFailed = false
for (const [name, res] of Object.entries(pkg)) {
  const icon = res.ok ? '✅' : res.optional ? '⚠️ ' : '❌'
  console.log(`  ${icon} ${name}: ${res.detail}`)
  if (!res.ok && !res.optional) loadFailed = true
}

const targets = []
if (process.env.MYSQL_HOST || process.env.MYSQL_URL) {
  if (process.env.MYSQL_URL) {
    const u = new URL(process.env.MYSQL_URL)
    targets.push({
      kind: 'mysql',
      host: u.hostname,
      port: Number(u.port) || 3306,
      username: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      database: u.pathname.replace(/^\//, '') || undefined,
    })
  } else {
    targets.push({
      kind: 'mysql',
      host: process.env.MYSQL_HOST,
      port: Number(process.env.MYSQL_PORT) || 3306,
      username: process.env.MYSQL_USER || 'root',
      password: process.env.MYSQL_PASS || '',
      database: process.env.MYSQL_DB || undefined,
    })
  }
}
if (process.env.DM_HOST) {
  targets.push({
    kind: 'dm',
    host: process.env.DM_HOST,
    port: Number(process.env.DM_PORT) || 5236,
    username: process.env.DM_USER || 'SYSDBA',
    password: process.env.DM_PASS || '',
  })
}
if (process.env.KB_HOST) {
  targets.push({
    kind: 'kingbase',
    host: process.env.KB_HOST,
    port: Number(process.env.KB_PORT) || 54321,
    username: process.env.KB_USER || 'system',
    password: process.env.KB_PASS || '',
    database: process.env.KB_DB || 'kingbase',
  })
}
if (process.env.XUGU_HOST) {
  targets.push({
    kind: 'xugu',
    host: process.env.XUGU_HOST,
    port: Number(process.env.XUGU_PORT) || 5138,
    username: process.env.XUGU_USER || 'SYSDBA',
    password: process.env.XUGU_PASS || '',
    database: process.env.XUGU_DB || 'SYSTEM',
    driverPath: process.env.XUGU_DRIVER_PATH || undefined,
  })
}

if (targets.length) {
  console.log('\nLive database connectivity check:')
  for (const t of targets) {
    try {
      const conn = await connectDriver(t)
      const dialect = getDialect(t.kind)
      const info = await dialect.serverInfo(conn)
      const cats = await dialect.listCatalogs(conn)
      const schemas = await dialect.listSchemas(conn)
      console.log(`  ✅ ${t.kind} ${t.host}:${t.port} → ${info.version} (catalogs=${cats.length}, schemas=${schemas.length})`)
      await conn.close()
    } catch (err) {
      console.log(`  ❌ ${t.kind} ${t.host}:${t.port} → ${err.message}`)
      loadFailed = true
    }
  }
} else {
  console.log('\n(Skip live checks — pass MYSQL_URL / DM_HOST / KB_HOST to test live servers.)')
}

process.exit(loadFailed ? 1 : 0)
