import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { backupToSqlFile, restoreFromSqlFile } from '../../desktop/db/backup.mjs'
import { compareTableData } from '../../desktop/db/dataCompare.mjs'
import { getDialect } from '../../desktop/db/dialects/index.mjs'
import { buildSyncScript, compareSchemas } from '../../desktop/db/diff.mjs'
import { connectDriver } from '../../desktop/db/drivers/index.mjs'
import { buildMigrationPlan, runMigration } from '../../desktop/db/migrate.mjs'
import {
  buildAlterUserSql,
  buildCreateUserSql,
  buildDropUserSql,
  buildGrantRevokeSql,
  getUserDetail,
  listUsers,
} from '../../desktop/db/users.mjs'

const MYSQL_HOST = process.env.MYSQL_HOST || '127.0.0.1'
const MYSQL_PORT = Number(process.env.MYSQL_PORT || 13306)
const MYSQL_USER = process.env.MYSQL_USER || 'root'
const MYSQL_PASS = process.env.MYSQL_PASS || 'wyl_dev_password'

async function openMysql(database) {
  return connectDriver({ kind: 'mysql', host: MYSQL_HOST, port: MYSQL_PORT, username: MYSQL_USER, password: MYSQL_PASS, database })
}

test('MySQL 8.0 end-to-end: metadata, compare, migrate, validate, data-diff, backup & restore', async () => {
  const src = await openMysql('wyl_test')
  const dst = await openMysql('wyl_test_target')
  const dialect = getDialect('mysql')
  const dir = await mkdtemp(path.join(tmpdir(), 'wyl-db-e2e-'))
  const migDb = 'wyl_e2e_mig'
  const rstDb = 'wyl_e2e_rst'

  try {
    // 1. ServerInfo & catalogs & objects
    const info = await dialect.serverInfo(src)
    assert.match(info.version, /^8\./)
    const catalogs = await dialect.listCatalogs(src)
    assert.ok(catalogs.includes('wyl_test'))
    assert.ok(catalogs.includes('wyl_test_target'))
    const tables = await dialect.listObjects(src, { catalog: 'wyl_test', type: 'table' })
    const tableNames = tables.map(t => t.name)
    assert.ok(tableNames.includes('t_customer'))
    assert.ok(tableNames.includes('t_order'))
    assert.ok(tableNames.includes('t_no_pk_log'))

    // 2. Read unified TableMeta & DDL
    const orderMeta = await dialect.readTable(src, { catalog: 'wyl_test', name: 't_order' })
    assert.deepEqual(orderMeta.primaryKey?.columns, ['id'])
    assert.equal(orderMeta.foreignKeys.length, 1)
    assert.equal(orderMeta.foreignKeys[0].refTable, 't_customer')
    assert.ok(orderMeta.checks.some(c => c.name === 'chk_order_amount'))
    const ddl = await dialect.objectDdl(src, { catalog: 'wyl_test', name: 't_order', type: 'table' })
    assert.match(ddl, /CREATE TABLE/)

    // 3. Schema Compare & Sync preview (wyl_test vs wyl_test_target)
    const cmp = await compareSchemas({
      srcConn: src,
      srcDialect: dialect,
      srcCatalog: 'wyl_test',
      dstConn: dst,
      dstDialect: dialect,
      dstCatalog: 'wyl_test_target',
      types: ['table', 'view'],
    })
    assert.ok(cmp.summary.added >= 2)
    assert.ok(cmp.summary.modified >= 1)
    const sync = buildSyncScript(
      cmp.items,
      cmp.items.filter(i => i.status !== 'equal').map(i => i.key),
      { dstKind: 'mysql', dstSchema: 'wyl_test_target', crossDialect: false },
    )
    assert.ok(sync.statements.length >= 3)

    // 4. Data Compare (t_customer)
    const custMeta = await dialect.readTable(src, { catalog: 'wyl_test', name: 't_customer' })
    const dc = await compareTableData({
      srcConn: src,
      srcKind: 'mysql',
      srcSchema: 'wyl_test',
      srcTable: 't_customer',
      dstConn: dst,
      dstKind: 'mysql',
      dstSchema: 'wyl_test_target',
      dstTable: 't_customer',
      pkColumns: ['id'],
      columns: ['id', 'code', 'name', 'balance'],
    })
    assert.equal(dc.summary.equal, 1)
    assert.equal(dc.summary.update, 1)
    assert.equal(dc.summary.insert, 2)
    assert.equal(dc.summary.delete, 1)
    assert.ok(custMeta.columns.length >= 8)

    // 5. Full Migration + Checksum Verification into fresh schema
    await src.query(`DROP DATABASE IF EXISTS \`${migDb}\``)
    await src.query(`CREATE DATABASE \`${migDb}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`)
    const migDst = await openMysql(migDb)
    try {
      const plan = await buildMigrationPlan({
        srcConn: src,
        srcDialect: dialect,
        srcCatalog: 'wyl_test',
        dstDialect: dialect,
        dstSchema: migDb,
        tableNames: ['t_order', 't_customer'],
      })
      // Parent t_customer must be ordered before child t_order
      assert.equal(plan[0].name, 't_customer')
      assert.equal(plan[1].name, 't_order')

      const migRes = await runMigration({
        jobId: 'e2e-mig',
        checkpointDir: path.join(dir, 'cp'),
        srcConn: src,
        srcDialect: dialect,
        srcCatalog: 'wyl_test',
        dstConn: migDst,
        dstDialect: dialect,
        dstCatalog: migDb,
        tables: plan.map(p => ({ name: p.name, table: p.table, createDdl: true, copyData: true })),
        batchSize: 2,
        validateChecksum: true,
        addForeignKeys: true,
      })
      assert.equal(migRes.report.totalFailedRows, 0)
      assert.equal(migRes.report.totalMigratedRows, 8)
      assert.equal(migRes.report.fkErrors.length, 0)
      assert.ok(migRes.report.tables.every(t => t.checksumMatch === true))
      assert.match(migRes.markdown, /数据迁移报告/)

      // Verify schema compare after migration is 0 diff on those tables
      const afterCmp = await compareSchemas({
        srcConn: src,
        srcDialect: dialect,
        srcCatalog: 'wyl_test',
        dstConn: migDst,
        dstDialect: dialect,
        dstCatalog: migDb,
        types: ['table'],
      })
      const custDiff = afterCmp.items.find(i => i.name === 't_customer')
      assert.equal(custDiff?.status, 'equal')
    } finally {
      await migDst.close()
    }

    // 6. Backup & Restore round-trip into fresh schema
    const sqlPath = path.join(dir, 'backup.sql')
    const bk = await backupToSqlFile({
      conn: src,
      dialect,
      catalog: 'wyl_test',
      tableNames: ['t_customer', 't_order'],
      filePath: sqlPath,
      includeViews: false,
    })
    assert.equal(bk.tableCount, 2)
    assert.equal(bk.rowCount, 8)

    await src.query(`DROP DATABASE IF EXISTS \`${rstDb}\``)
    await src.query(`CREATE DATABASE \`${rstDb}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`)
    const rstConn = await openMysql(rstDb)
    try {
      // Rewrite backup namespace reference for isolated restore check
      const { readFile, writeFile } = await import('node:fs/promises')
      const content = (await readFile(sqlPath, 'utf8')).replaceAll('`wyl_test`', `\`${rstDb}\``)
      await writeFile(sqlPath, content, 'utf8')
      const rst = await restoreFromSqlFile({ conn: rstConn, kind: 'mysql', filePath: sqlPath, stopOnError: true })
      assert.equal(rst.failed, 0, JSON.stringify(rst.errors))
      const cnt = await rstConn.query('SELECT COUNT(*) FROM t_order')
      assert.equal(Number(cnt.rows[0][0]), 4)
    } finally {
      await rstConn.close()
    }
  } finally {
    await src.query(`DROP DATABASE IF EXISTS \`${migDb}\``).catch(() => {})
    await src.query(`DROP DATABASE IF EXISTS \`${rstDb}\``).catch(() => {})
    await src.close()
    await dst.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('MySQL 8.0 end-to-end: user lifecycle, lock/unlock, password change, grant & revoke', async () => {
  const conn = await openMysql('wyl_test')
  const testUser = 'wyl_e2e_user'
  const testHost = '%'
  const cleanup = async () => {
    for (const sql of buildDropUserSql('mysql', { name: testUser, host: testHost })) {
      await conn.query(sql.replace(/^DROP USER/, 'DROP USER IF EXISTS')).catch(() => {})
    }
  }
  try {
    await cleanup()

    // 1. Create user
    for (const sql of buildCreateUserSql('mysql', { name: testUser, host: testHost, password: 'InitPass!123' })) {
      await conn.query(sql)
    }
    const usersAfterCreate = await listUsers(conn, 'mysql')
    const created = usersAfterCreate.find(u => u.name === testUser && u.host === testHost)
    assert.ok(created, 'created user should appear in listUsers')
    assert.equal(created.locked, false)

    // 2. Grant database and table privileges
    for (const sql of buildGrantRevokeSql('mysql', {
      action: 'grant',
      userName: testUser,
      userHost: testHost,
      scope: 'database',
      target: 'wyl_test',
      privileges: ['SELECT', 'INSERT'],
    })) {
      await conn.query(sql)
    }
    const detail1 = await getUserDetail(conn, 'mysql', { name: testUser, host: testHost })
    const dbGrant = detail1.grants.find(g => g.scope === 'database' && g.target === 'wyl_test')
    assert.ok(dbGrant, 'database grant should be returned in getUserDetail')
    assert.ok(dbGrant.privileges.includes('SELECT'))
    assert.ok(dbGrant.privileges.includes('INSERT'))

    // 3. Revoke INSERT
    for (const sql of buildGrantRevokeSql('mysql', {
      action: 'revoke',
      userName: testUser,
      userHost: testHost,
      scope: 'database',
      target: 'wyl_test',
      privileges: ['INSERT'],
    })) {
      await conn.query(sql)
    }
    const detail2 = await getUserDetail(conn, 'mysql', { name: testUser, host: testHost })
    const dbGrant2 = detail2.grants.find(g => g.scope === 'database' && g.target === 'wyl_test')
    assert.ok(dbGrant2?.privileges.includes('SELECT'))
    assert.equal(dbGrant2?.privileges.includes('INSERT'), false)

    // 4. Lock, expire password, unlock
    for (const sql of buildAlterUserSql('mysql', { name: testUser, host: testHost, locked: true, expirePassword: true })) {
      await conn.query(sql)
    }
    const lockedUser = (await listUsers(conn, 'mysql')).find(u => u.name === testUser && u.host === testHost)
    assert.equal(lockedUser?.locked, true)
    assert.equal(lockedUser?.passwordExpired, true)

    for (const sql of buildAlterUserSql('mysql', { name: testUser, host: testHost, newPassword: 'NewPass!456', locked: false })) {
      await conn.query(sql)
    }
    const unlockedUser = (await listUsers(conn, 'mysql')).find(u => u.name === testUser && u.host === testHost)
    assert.equal(unlockedUser?.locked, false)
    assert.equal(unlockedUser?.passwordExpired, false)

    // 5. Verify new password can actually log in (opt in to RSA public key retrieval for local caching_sha2_password)!
    const testConn = await connectDriver({
      kind: 'mysql',
      host: MYSQL_HOST,
      port: MYSQL_PORT,
      username: testUser,
      password: 'NewPass!456',
      database: 'wyl_test',
      allowPublicKeyRetrieval: true,
    })
    try {
      const r = await testConn.query('SELECT COUNT(*) FROM t_customer')
      assert.ok(Number(r.rows[0][0]) >= 1)
    } finally {
      await testConn.close()
    }

    // 6. Drop user
    for (const sql of buildDropUserSql('mysql', { name: testUser, host: testHost })) {
      await conn.query(sql)
    }
    const finalUsers = await listUsers(conn, 'mysql')
    assert.equal(finalUsers.some(u => u.name === testUser && u.host === testHost), false)
  } finally {
    await cleanup()
    await conn.close()
  }
})
