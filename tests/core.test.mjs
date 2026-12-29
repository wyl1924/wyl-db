import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { compareDatabaseData, diffRowSets } from '../desktop/db/dataCompare.mjs'
import { parseTypeString, formatType } from '../desktop/db/dialects/common.mjs'
import { createNamespaceSql, dropObjectSql, formatLiteral, generateAlterTableSql, generateCreateTableSql, pageSql } from '../desktop/db/dialects/ddl.mjs'
import { classifySqlSafety, splitStatements, statementAtLine } from '../desktop/db/dialects/split.mjs'
import { canonicalTypeSignature, mapColumnType } from '../desktop/db/dialects/typeMap.mjs'
import { buildSyncScript, diffTables, topologicalTables } from '../desktop/db/diff.mjs'
import { connectXugu, normaliseXuguResult } from '../desktop/db/drivers/xugu.mjs'
import { exportSanitizedConnections } from '../desktop/db/store.mjs'
import { csvCell, exportRowsToFile, formatRowsAsExcelXml, formatRowsAsInsert, parseCsvLine } from '../desktop/db/transfer.mjs'
import {
  buildAlterUserSql,
  buildCreateUserSql,
  buildDropUserSql,
  buildGrantRevokeSql,
  parseMysqlGrantLine,
  redactPasswordSql,
} from '../desktop/db/users.mjs'

test('parseTypeString handles unsigned, decimal, enum, char-length semantics', () => {
  const u = parseTypeString('int(11) unsigned')
  assert.equal(u.name, 'int')
  assert.equal(u.unsigned, true)
  assert.equal(u.length, 11)

  const dec = parseTypeString('DECIMAL(18, 2)')
  assert.equal(dec.name, 'decimal')
  assert.equal(dec.precision, 18)
  assert.equal(dec.scale, 2)

  const en = parseTypeString("enum('active','it''s','closed')")
  assert.deepEqual(en.values, ['active', "it's", 'closed'])

  const vc = parseTypeString('VARCHAR(50 CHAR)')
  assert.equal(vc.length, 50)
  assert.equal(vc.lengthUnit, 'char')
  assert.equal(formatType(vc), 'VARCHAR(50 CHAR)')
})

test('splitStatements handles MySQL DELIMITER, comments, and quoted semicolons', () => {
  const script = `
    -- leading comment
    SELECT 'a;b' AS txt;
    DELIMITER //
    CREATE PROCEDURE p_test()
    BEGIN
      INSERT INTO t VALUES (1);
      SELECT 2;
    END //
    DELIMITER ;
    SELECT 3;
  `
  const stmts = splitStatements(script, 'mysql')
  assert.equal(stmts.length, 3)
  assert.match(stmts[0].sql, /SELECT 'a;b'/)
  assert.match(stmts[1].sql, /CREATE PROCEDURE p_test/)
  assert.match(stmts[2].sql, /SELECT 3/)
  assert.equal(statementAtLine(script, 'mysql', stmts[2].startLine)?.sql, 'SELECT 3')
})

test('splitStatements handles DM PL/SQL blocks and standalone slash terminator', () => {
  const script = `
    CREATE TABLE t1 (id INT);
    CREATE OR REPLACE PROCEDURE p_demo AS
    BEGIN
      IF 1 = 1 THEN
        INSERT INTO t1 VALUES (1);
      END IF;
    END;
    /
    SELECT * FROM t1;
  `
  const stmts = splitStatements(script, 'dm')
  assert.equal(stmts.length, 3)
  assert.match(stmts[0].sql, /^CREATE TABLE t1/)
  assert.match(stmts[1].sql, /END IF;/)
  assert.match(stmts[2].sql, /^SELECT \* FROM t1/)
})

test('splitStatements handles Kingbase dollar-quoted functions', () => {
  const script = `
    CREATE FUNCTION f_add(a int, b int) RETURNS int AS $$
    BEGIN
      RETURN a + b;
    END;
    $$ LANGUAGE plpgsql;
    SELECT f_add(1, 2);
  `
  const stmts = splitStatements(script, 'kingbase')
  assert.equal(stmts.length, 2)
  assert.match(stmts[0].sql, /LANGUAGE plpgsql/)
  assert.match(stmts[1].sql, /SELECT f_add/)
})

test('classifySqlSafety flags dangerous writes and allows reads', () => {
  assert.equal(classifySqlSafety('SELECT * FROM t').dangerous, false)
  assert.equal(classifySqlSafety('DELETE FROM t WHERE id = 1').dangerous, false)
  assert.equal(classifySqlSafety('DELETE FROM t').dangerous, true)
  assert.equal(classifySqlSafety('UPDATE t SET a = 1').dangerous, true)
  assert.equal(classifySqlSafety('UPDATE t SET a = 1 WHERE id = 1').dangerous, false)
  assert.equal(classifySqlSafety('DROP TABLE t').dangerous, true)
  assert.equal(classifySqlSafety('TRUNCATE TABLE t').dangerous, true)
  assert.equal(classifySqlSafety('ALTER TABLE t ADD c INT').dangerous, true)
})

test('bidirectional type mapping across MySQL, DM8, and KingbaseES', () => {
  const m1 = mapColumnType(parseTypeString('int unsigned'), 'mysql', 'dm')
  assert.equal(m1.sql, 'BIGINT')
  assert.ok(m1.warnings.length > 0)

  const m2 = mapColumnType(parseTypeString('varchar(50)'), 'mysql', 'dm', { dstInfo: { lengthInChar: false } })
  assert.equal(m2.sql, 'VARCHAR(150)')

  const m3 = mapColumnType(parseTypeString('json'), 'mysql', 'kingbase', { dstInfo: { compatMode: 'pg' } })
  assert.equal(m3.sql, 'JSONB')

  const m4 = mapColumnType(parseTypeString('tinyint(1)'), 'mysql', 'kingbase')
  assert.equal(m4.sql, 'BOOLEAN')

  const m5 = mapColumnType(parseTypeString('datetime'), 'mysql', 'dm')
  assert.equal(m5.sql, 'DATETIME')
  assert.ok(m5.warnings.some(w => w.includes('0000-00-00')))

  const back = mapColumnType(parseTypeString('bytea'), 'kingbase', 'mysql')
  assert.equal(back.sql, 'LONGBLOB')

  assert.equal(canonicalTypeSignature(parseTypeString('tinyint(1)'), 'mysql'), canonicalTypeSignature(parseTypeString('boolean'), 'kingbase'))
  assert.equal(canonicalTypeSignature(parseTypeString('json'), 'mysql'), canonicalTypeSignature(parseTypeString('jsonb'), 'kingbase'))
})

test('generateCreateTableSql and generateAlterTableSql work across all 3 dialects', () => {
  const baseTable = {
    kind: 'mysql',
    catalog: 'shop',
    name: 't_order',
    comment: '订单表',
    columns: [
      { name: 'id', ordinal: 1, type: parseTypeString('bigint'), nullable: false, defaultExpr: null, autoIncrement: true, comment: '主键' },
      { name: 'amount', ordinal: 2, type: parseTypeString('decimal(14,2)'), nullable: false, defaultExpr: '0.00', autoIncrement: false },
    ],
    primaryKey: { name: 'PRIMARY', columns: ['id'] },
    indexes: [{ name: 'idx_amount', columns: [{ name: 'amount' }], unique: false, primary: false }],
    foreignKeys: [],
    checks: [{ name: 'chk_amt', expr: 'amount >= 0' }],
    extra: { engine: 'InnoDB', collation: 'utf8mb4_general_ci' },
  }

  const dmStmts = generateCreateTableSql(baseTable, 'dm', { targetSchema: 'SHOP' })
  assert.ok(dmStmts.some(s => s.includes('CREATE TABLE "SHOP"."t_order"') && s.includes('IDENTITY(1, 1)')))
  assert.ok(dmStmts.some(s => s.includes('CREATE INDEX "idx_amount"')))
  assert.ok(dmStmts.some(s => s.includes('COMMENT ON TABLE')))

  const kbStmts = generateCreateTableSql(baseTable, 'kingbase', { targetSchema: 'public' })
  assert.ok(kbStmts.some(s => s.includes('GENERATED BY DEFAULT AS IDENTITY')))

  const modified = structuredClone(baseTable)
  modified.columns.push({ name: 'note', ordinal: 3, type: parseTypeString('varchar(100)'), nullable: true, defaultExpr: null, autoIncrement: false })
  const alterMysql = generateAlterTableSql(baseTable, modified, 'mysql')
  assert.ok(alterMysql.some(s => s.includes('ADD COLUMN `note`')))
  const alterDm = generateAlterTableSql(baseTable, modified, 'dm', { targetSchema: 'SHOP' })
  assert.ok(alterDm.some(s => s.includes('ADD "note"')))

  assert.equal(pageSql('SELECT * FROM t', 'dm', 20, 10), 'SELECT * FROM t OFFSET 20 ROWS FETCH NEXT 10 ROWS ONLY')
  assert.equal(pageSql('SELECT * FROM t', 'mysql', 20, 10), 'SELECT * FROM t LIMIT 10 OFFSET 20')
  assert.match(createNamespaceSql('mysql', { name: 'db1', level: 'catalog', charset: 'utf8mb4' }), /CREATE DATABASE `db1`/)
  assert.equal(dropObjectSql('dm', { schema: 'SHOP', name: 't1', type: 'table' }), 'DROP TABLE "SHOP"."t1"')
})

test('cross-dialect schema diff and topological sync script ordering', () => {
  const parent = {
    kind: 'mysql',
    catalog: 'a',
    name: 't_parent',
    columns: [{ name: 'id', ordinal: 1, type: parseTypeString('int'), nullable: false, defaultExpr: null, autoIncrement: true }],
    primaryKey: { name: 'PRIMARY', columns: ['id'] },
    indexes: [],
    foreignKeys: [],
    checks: [],
  }
  const child = {
    kind: 'mysql',
    catalog: 'a',
    name: 't_child',
    columns: [
      { name: 'id', ordinal: 1, type: parseTypeString('int'), nullable: false, defaultExpr: null, autoIncrement: true },
      { name: 'pid', ordinal: 2, type: parseTypeString('int'), nullable: false, defaultExpr: null, autoIncrement: false },
    ],
    primaryKey: { name: 'PRIMARY', columns: ['id'] },
    indexes: [],
    foreignKeys: [{ name: 'fk_cp', columns: ['pid'], refTable: 't_parent', refColumns: ['id'] }],
    checks: [],
  }
  const ordered = topologicalTables([child, parent])
  assert.equal(ordered[0].name, 't_parent')
  assert.equal(ordered[1].name, 't_child')

  const dmParent = {
    kind: 'dm',
    schema: 'SHOP',
    name: 'T_PARENT',
    columns: [{ name: 'ID', ordinal: 1, type: parseTypeString('int'), nullable: false, defaultExpr: null, autoIncrement: true }],
    primaryKey: { name: 'PK_P', columns: ['ID'] },
    indexes: [],
    foreignKeys: [],
    checks: [],
  }
  assert.equal(diffTables(parent, dmParent, 'dm', { ignoreCase: true }).details.length, 0)

  const sync = buildSyncScript(
    [
      { key: 'table:t_child', type: 'table', name: 't_child', status: 'added', srcDdl: '', dstDdl: '', details: [], warnings: [], srcTable: child, dstTable: null },
      { key: 'table:t_parent', type: 'table', name: 't_parent', status: 'added', srcDdl: '', dstDdl: '', details: [], warnings: [], srcTable: parent, dstTable: null },
    ],
    ['table:t_child', 'table:t_parent'],
    { dstKind: 'dm', dstSchema: 'SHOP', crossDialect: true },
  )
  const createParentIdx = sync.statements.findIndex(s => s.includes('CREATE TABLE "SHOP"."t_parent"'))
  const createChildIdx = sync.statements.findIndex(s => s.includes('CREATE TABLE "SHOP"."t_child"'))
  const addFkIdx = sync.statements.findIndex(s => s.includes('FOREIGN KEY'))
  assert.ok(createParentIdx < createChildIdx)
  assert.ok(createChildIdx < addFkIdx)
})

test('data compare row diff generates exact INSERT/UPDATE/DELETE statements', () => {
  const res = diffRowSets(
    [
      [1, 'A', 10],
      [2, 'B-new', 20],
      [3, 'C', 30],
    ],
    [
      [1, 'A', 10],
      [2, 'B-old', 20],
      [9, 'Z', 90],
    ],
    ['id', 'name', 'amt'],
    ['id'],
    'mysql',
    '`db`.`t`',
  )
  assert.deepEqual(res.summary, { srcCount: 3, dstCount: 3, equal: 1, insert: 1, update: 1, delete: 1 })
  assert.ok(res.diffs.some(d => d.status === 'insert' && d.sql.includes("VALUES (3, 'C', 30)")))
  assert.ok(res.diffs.some(d => d.status === 'update' && d.sql.includes("SET `name` = 'B-new' WHERE `id` = 2")))
  assert.ok(res.diffs.some(d => d.status === 'delete' && d.sql.includes('WHERE `id` = 9')))
})

test('compareDatabaseData compares matching tables, handles case differences, and skips invalid tables', async () => {
  const srcMeta = {
    t_user: {
      columns: [{ name: 'id' }, { name: 'name' }, { name: 'extra_src' }],
      primaryKey: { columns: ['id'] },
    },
    t_same: {
      columns: [{ name: 'id' }, { name: 'val' }],
      primaryKey: { columns: ['id'] },
    },
    t_nopk: {
      columns: [{ name: 'k' }],
      primaryKey: null,
    },
    t_missing_dst: {
      columns: [{ name: 'id' }],
      primaryKey: { columns: ['id'] },
    },
  }
  const dstMeta = {
    T_USER: {
      columns: [{ name: 'ID' }, { name: 'NAME' }],
      primaryKey: { columns: ['ID'] },
    },
    T_SAME: {
      columns: [{ name: 'ID' }, { name: 'VAL' }],
      primaryKey: { columns: ['ID'] },
    },
    T_NOPK: {
      columns: [{ name: 'K' }],
      primaryKey: null,
    },
  }
  const srcRows = {
    t_user: [[1, 'Alice'], [2, 'Bob-new'], [3, 'Carol']],
    t_same: [[1, 'ok']],
  }
  const dstRows = {
    T_USER: [[1, 'Alice'], [2, 'Bob-old']],
    T_SAME: [[1, 'ok']],
  }
  const srcDialect = {
    kind: 'mysql',
    listObjects: async () => Object.keys(srcMeta).map(name => ({ name, type: 'table' })),
    readTable: async (_c, { name }) => srcMeta[name],
  }
  const dstDialect = {
    kind: 'dm',
    listObjects: async () => [...Object.keys(dstMeta), 'T_ONLY_DST'].map(name => ({ name, type: 'table' })),
    readTable: async (_c, { name }) => dstMeta[name],
  }
  const srcConn = {
    query: async sql => {
      const m = /FROM `[^`]+`\.`([^`]+)`/.exec(sql)
      return { columns: [], rows: srcRows[m[1]] || [] }
    },
  }
  const dstConn = {
    query: async sql => {
      const m = /FROM "[^"]+"\."([^"]+)"/.exec(sql)
      return { columns: [], rows: dstRows[m[1]] || [] }
    },
  }

  const res = await compareDatabaseData({
    srcConn,
    srcDialect,
    srcCatalog: 'src_db',
    dstConn,
    dstDialect,
    dstSchema: 'DST_SCHEMA',
    ignoreCase: true,
    maxRows: 100,
  })
  assert.equal(res.summary.totalTables, 5)
  assert.equal(res.summary.comparedTables, 2)
  assert.equal(res.summary.diffTables, 1)
  assert.equal(res.summary.equalTables, 1)
  assert.equal(res.summary.skippedTables, 3)
  assert.equal(res.summary.insert, 1)
  assert.equal(res.summary.update, 1)
  assert.equal(res.summary.delete, 0)
  const userDiff = res.tables.find(t => t.srcTable === 't_user')
  assert.equal(userDiff?.dstTable, 'T_USER')
  assert.deepEqual(userDiff?.columns, ['ID', 'NAME'])
  assert.ok(userDiff?.diffs.some(d => d.status === 'insert' && d.sql.includes('"DST_SCHEMA"."T_USER"')))
  assert.ok(userDiff?.diffs.some(d => d.status === 'update' && d.sql.includes('SET "NAME" = \'Bob-new\' WHERE "ID" = 2')))
  assert.equal(res.tables.find(t => t.srcTable === 't_nopk')?.skipReason, '源表无主键')
  assert.equal(res.tables.find(t => t.srcTable === 't_missing_dst')?.skipReason, '目标库缺少同名表')
  assert.equal(res.tables.find(t => t.srcTable === 'T_ONLY_DST')?.skipReason, '仅目标库存在')

  // Single-table override comparison
  const single = await compareDatabaseData({
    srcConn,
    srcDialect,
    srcCatalog: 'src_db',
    dstConn,
    dstDialect,
    dstSchema: 'DST_SCHEMA',
    tableNames: ['t_user'],
    dstTableOverride: 'T_USER',
    ignoreCase: true,
  })
  assert.equal(single.tables.length, 1)
  assert.equal(single.tables[0].status, 'diff')
})

test('CSV, SQL, Excel export and sanitized connection export', async () => {
  assert.equal(csvCell('a,b"c'), '"a,b""c"')
  assert.deepEqual(parseCsvLine('1,"a,b""c",'), ['1', 'a,b"c', ''])
  assert.equal(formatLiteral(true, 'kingbase'), 'TRUE')
  assert.equal(formatLiteral(Buffer.from('AB', 'hex'), 'dm'), "HEXTORAW('AB')")
  assert.match(formatRowsAsInsert(['id', 'name'], [[1, '中文']], 'mysql', 't', 'db'), /INSERT INTO `db`.`t`/)
  assert.match(formatRowsAsExcelXml(['id', 'name'], [[1, '你好']], '客户'), /<Workbook/)

  const dir = await mkdtemp(path.join(tmpdir(), 'wyl-db-test-'))
  try {
    const csvPath = path.join(dir, 'out.csv')
    await exportRowsToFile({ filePath: csvPath, format: 'csv', columns: ['id', 'name'], rows: [[1, '测试']], kind: 'mysql' })
    const txt = await readFile(csvPath, 'utf8')
    assert.ok(txt.startsWith('\uFEFFid,name'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  const sanitized = exportSanitizedConnections([{ id: '1', name: 'x', kind: 'mysql', groupId: 'prod', host: '1.2.3.4', port: 3306, username: 'root', password: 'SECRET' }], [{ id: 'prod', name: '生产', envKind: 'prod' }])
  assert.equal('password' in sanitized.connections[0], false)
})

test('XuguDB dialect: type mapping, DDL, ALTER, pagination, PL/SQL split, diff, and result normaliser', async () => {
  // Type mapping: MySQL/DM/Kingbase ↔ XuguDB
  assert.equal(mapColumnType(parseTypeString('tinyint(1)'), 'mysql', 'xugu').sql, 'BOOLEAN')
  assert.equal(mapColumnType(parseTypeString('int unsigned'), 'mysql', 'xugu').sql, 'BIGINT')
  assert.equal(mapColumnType(parseTypeString('json'), 'mysql', 'xugu').sql, 'CLOB')
  assert.equal(mapColumnType(parseTypeString('uuid'), 'kingbase', 'xugu').sql, 'GUID')
  assert.equal(mapColumnType(parseTypeString('guid'), 'xugu', 'kingbase').sql, 'UUID')
  assert.equal(mapColumnType(parseTypeString('guid'), 'xugu', 'mysql').sql, 'CHAR(36)')
  assert.equal(mapColumnType(parseTypeString('guid'), 'xugu', 'dm').sql, 'VARCHAR(36)')
  assert.equal(mapColumnType(parseTypeString('clob'), 'xugu', 'mysql').sql, 'LONGTEXT')
  assert.equal(mapColumnType(parseTypeString('blob'), 'xugu', 'kingbase').sql, 'BYTEA')
  assert.equal(canonicalTypeSignature(parseTypeString('uuid'), 'kingbase'), canonicalTypeSignature(parseTypeString('guid'), 'xugu'))

  // DDL & ALTER & Namespace & Pagination
  const srcTable = {
    kind: 'mysql',
    catalog: 'shop',
    name: 't_user',
    comment: '用户表',
    columns: [
      { name: 'id', ordinal: 1, type: parseTypeString('bigint'), nullable: false, defaultExpr: null, autoIncrement: true },
      { name: 'name', ordinal: 2, type: parseTypeString('varchar(64)'), nullable: false, defaultExpr: null, autoIncrement: false },
    ],
    primaryKey: { name: 'PRIMARY', columns: ['id'] },
    indexes: [{ name: 'idx_name', columns: [{ name: 'name' }], unique: false, primary: false }],
    foreignKeys: [],
    checks: [],
  }
  const xgCreate = generateCreateTableSql(srcTable, 'xugu', { targetSchema: 'SYSDBA' })
  assert.ok(xgCreate.some(s => s.includes('CREATE TABLE "SYSDBA"."t_user"') && s.includes('IDENTITY(1, 1)')))
  assert.ok(xgCreate.some(s => s.includes('CREATE INDEX "idx_name"')))
  assert.ok(xgCreate.some(s => s.includes('COMMENT ON TABLE')))

  const xgMod = structuredClone(srcTable)
  xgMod.kind = 'xugu'
  xgMod.schema = 'SYSDBA'
  xgMod.columns[1] = { ...xgMod.columns[1], type: parseTypeString('varchar(128)') }
  const xgAlter = generateAlterTableSql({ ...srcTable, kind: 'xugu', schema: 'SYSDBA' }, xgMod, 'xugu', { targetSchema: 'SYSDBA' })
  assert.ok(xgAlter.some(s => s.includes('MODIFY "name" VARCHAR(128)')))

  assert.match(createNamespaceSql('xugu', { name: 'biz_db', level: 'catalog' }), /CREATE DATABASE "biz_db" CHAR_SET 'UTF8'/)
  assert.equal(pageSql('SELECT * FROM t', 'xugu', 10, 20), 'SELECT * FROM t LIMIT 20 OFFSET 10')
  assert.equal(formatLiteral(true, 'xugu'), 'TRUE')
  assert.equal(formatLiteral(Buffer.from('AA', 'hex'), 'xugu'), "X'AA'")

  // PL/SQL splitting
  const xgScript = `
    CREATE TABLE t_xg (id INT);
    CREATE OR REPLACE PROCEDURE p_xg AS
    BEGIN
      INSERT INTO t_xg VALUES (1);
    END;
    /
    SELECT * FROM t_xg;
  `
  const stmts = splitStatements(xgScript, 'xugu')
  assert.equal(stmts.length, 3)
  assert.match(stmts[2].sql, /^SELECT \* FROM t_xg/)

  // Cross-dialect diff ignoring case
  const xgTable = {
    kind: 'xugu',
    schema: 'SYSDBA',
    name: 'T_USER',
    comment: '用户表',
    columns: [
      { name: 'ID', ordinal: 1, type: parseTypeString('bigint'), nullable: false, defaultExpr: null, autoIncrement: true },
      { name: 'NAME', ordinal: 2, type: parseTypeString('varchar(64)'), nullable: false, defaultExpr: null, autoIncrement: false },
    ],
    primaryKey: { name: 'PK_USER', columns: ['ID'] },
    indexes: [{ name: 'IDX_NAME', columns: [{ name: 'NAME' }], unique: false, primary: false }],
    foreignKeys: [],
    checks: [],
  }
  assert.equal(diffTables(srcTable, xgTable, 'xugu', { ignoreCase: true }).details.length, 0)

  // Heterogeneous driver result normaliser
  const r1 = normaliseXuguResult([[['1', '张三']], [{ name: 'id' }, { name: 'name' }]], 100, false, 5)
  assert.deepEqual(r1.columns.map(c => c.name), ['id', 'name'])
  assert.deepEqual(r1.rows, [['1', '张三']])
  const r2 = normaliseXuguResult({ rows: [{ ID: 2, NAME: '李四' }] }, 100, false, 3)
  assert.deepEqual(r2.columns.map(c => c.name), ['ID', 'NAME'])
  assert.deepEqual(r2.rows, [[2, '李四']])
  const r3 = normaliseXuguResult({ affectedRows: 7 }, 100, false, 2)
  assert.equal(r3.affected, 7)

  // Missing official driver reports actionable error including JDBC URL
  await assert.rejects(
    () => connectXugu({ kind: 'xugu', host: '10.0.0.1', port: 5138, username: 'SYSDBA', password: '', database: 'SYSTEM', driverPath: '/nonexistent/xugu' }),
    /XuguDB-NodeJS.*jdbc:xugu:\/\/10\.0\.0\.1:5138\/SYSTEM/,
  )
})

test('user management SQL builders, grant parser, and password redaction across all 4 dialects', () => {
  // MySQL create / alter / drop / grant / revoke
  const myCreate = buildCreateUserSql('mysql', {
    name: 'app_user',
    host: '10.0.%',
    password: "P@'ss\\1",
    authPlugin: 'caching_sha2_password',
    locked: true,
    roles: ['reader@%'],
  })
  assert.match(myCreate[0], /^CREATE USER 'app_user'@'10\.0\.%' IDENTIFIED WITH caching_sha2_password BY 'P@''ss\\\\1' ACCOUNT LOCK$/)
  assert.equal(myCreate[1], "GRANT 'reader'@'%' TO 'app_user'@'10.0.%'")
  assert.equal(redactPasswordSql(myCreate[0]), "CREATE USER 'app_user'@'10.0.%' IDENTIFIED WITH caching_sha2_password BY '******' ACCOUNT LOCK")

  const myAlter = buildAlterUserSql('mysql', { name: 'app_user', host: '%', newPassword: 'new', locked: false, expirePassword: true })
  assert.equal(myAlter.length, 3)
  assert.equal(redactPasswordSql(myAlter[0]), "ALTER USER 'app_user'@'%' IDENTIFIED BY '******'")
  assert.equal(myAlter[1], "ALTER USER 'app_user'@'%' ACCOUNT UNLOCK")
  assert.equal(myAlter[2], "ALTER USER 'app_user'@'%' PASSWORD EXPIRE")
  assert.deepEqual(buildDropUserSql('mysql', { name: 'app_user', host: 'localhost' }), ["DROP USER 'app_user'@'localhost'"])

  assert.deepEqual(
    buildGrantRevokeSql('mysql', { action: 'grant', userName: 'app_user', userHost: '%', scope: 'database', target: 'wyl_test', privileges: ['SELECT', 'INSERT'], withGrantOption: true }),
    ["GRANT SELECT, INSERT ON `wyl_test`.* TO 'app_user'@'%' WITH GRANT OPTION"],
  )
  assert.deepEqual(
    buildGrantRevokeSql('mysql', { action: 'revoke', userName: 'app_user', userHost: '%', scope: 'table', targetSchema: 'wyl_test', targetObject: 't_order', privileges: ['DELETE'] }),
    ["REVOKE DELETE ON `wyl_test`.`t_order` FROM 'app_user'@'%'"],
  )

  // MySQL SHOW GRANTS parser
  const gGlobal = parseMysqlGrantLine("GRANT USAGE ON *.* TO `app_user`@`%`")
  assert.equal(gGlobal.scope, 'global')
  assert.deepEqual(gGlobal.privileges, ['USAGE'])
  const gDb = parseMysqlGrantLine("GRANT SELECT, INSERT, UPDATE ON `wyl_test`.* TO `app_user`@`%` WITH GRANT OPTION")
  assert.equal(gDb.scope, 'database')
  assert.equal(gDb.target, 'wyl_test')
  assert.equal(gDb.withGrantOption, true)
  assert.deepEqual(gDb.privileges, ['SELECT', 'INSERT', 'UPDATE'])
  const gTbl = parseMysqlGrantLine("GRANT SELECT (`id`, `name`), UPDATE ON `wyl_test`.`t_customer` TO `app_user`@`%`")
  assert.equal(gTbl.scope, 'table')
  assert.equal(gTbl.target, 'wyl_test.t_customer')
  assert.deepEqual(gTbl.privileges, ['SELECT (`id`, `name`)', 'UPDATE'])
  const gRole = parseMysqlGrantLine("GRANT `app_role`@`%` TO `app_user`@`%`")
  assert.equal(gRole.scope, 'role')
  assert.deepEqual(gRole.privileges, ['app_role@%'])

  // DM8
  const dmCreate = buildCreateUserSql('dm', { name: 'BIZ', password: 'Dm"Pass', defaultTablespace: 'MAIN', roles: ['RESOURCE'] })
  assert.equal(dmCreate[0], 'CREATE USER "BIZ" IDENTIFIED BY "Dm""Pass" DEFAULT TABLESPACE "MAIN"')
  assert.equal(redactPasswordSql(dmCreate[0]), 'CREATE USER "BIZ" IDENTIFIED BY "******" DEFAULT TABLESPACE "MAIN"')
  assert.equal(dmCreate[1], 'GRANT "RESOURCE" TO "BIZ"')
  assert.deepEqual(buildDropUserSql('dm', { name: 'BIZ', cascade: true }), ['DROP USER "BIZ" CASCADE'])
  assert.deepEqual(
    buildGrantRevokeSql('dm', { action: 'grant', userName: 'BIZ', scope: 'role', privileges: ['DBA'], withGrantOption: true }),
    ['GRANT "DBA" TO "BIZ" WITH ADMIN OPTION'],
  )

  // KingbaseES
  const kbCreate = buildCreateUserSql('kingbase', { name: 'kb_app', password: "s'1", canLogin: true, isSuper: false, connLimit: 10, validUntil: '2030-12-31' })
  assert.equal(kbCreate[0], "CREATE ROLE \"kb_app\" WITH LOGIN PASSWORD 's''1' CONNECTION LIMIT 10 VALID UNTIL '2030-12-31'")
  assert.equal(redactPasswordSql(kbCreate[0]), "CREATE ROLE \"kb_app\" WITH LOGIN PASSWORD '******' CONNECTION LIMIT 10 VALID UNTIL '2030-12-31'")
  const kbAlter = buildAlterUserSql('kingbase', { name: 'kb_app', locked: true, connLimit: null, validUntil: null })
  assert.deepEqual(kbAlter, ["ALTER ROLE \"kb_app\" WITH NOLOGIN CONNECTION LIMIT -1 VALID UNTIL 'infinity'"])
  assert.deepEqual(
    buildGrantRevokeSql('kingbase', { action: 'grant', userName: 'kb_app', scope: 'schema', target: 'public', privileges: ['USAGE', 'CREATE'] }),
    ['GRANT USAGE, CREATE ON SCHEMA "public" TO "kb_app"'],
  )
  assert.deepEqual(buildDropUserSql('kingbase', { name: 'kb_app' }), ['DROP ROLE "kb_app"'])

  // XuguDB
  const xgCreate = buildCreateUserSql('xugu', { name: 'XG_APP', password: "xg'pwd", locked: false })
  assert.equal(xgCreate[0], "CREATE USER \"XG_APP\" IDENTIFIED BY 'xg''pwd'")
  assert.equal(redactPasswordSql(xgCreate[0]), "CREATE USER \"XG_APP\" IDENTIFIED BY '******'")
  assert.deepEqual(buildDropUserSql('xugu', { name: 'XG_APP', cascade: true }), ['DROP USER "XG_APP" CASCADE'])

  // Safety: invalid privilege token is rejected
  assert.throws(
    () => buildGrantRevokeSql('mysql', { action: 'grant', userName: 'u', scope: 'global', privileges: ['SELECT; DROP TABLE x'] }),
    /无效的权限标识/,
  )
})
