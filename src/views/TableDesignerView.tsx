import React, { useEffect, useState } from 'react'
import { Eye, Play, Plus, Trash2 } from 'lucide-react'
import { dbKindShort } from '../core/sqlTools.ts'
import type { ColumnMeta, DbKind, ForeignKeyMeta, IndexMeta, TableMeta } from '../core/types.ts'
import { bridge, type LiveSessionInfo, type StoredConnection } from '../platform/bridge.ts'
import { Notice, Tag } from '../components/UiPrimitives.tsx'

interface TableDesignerViewProps {
  profile: StoredConnection
  session: LiveSessionInfo | null
  schema?: string
  /** Undefined when designing a new table. */
  tableName?: string
  onSaved: (name: string) => void
  onNotify: (msg: string) => void
}

const COMMON_TYPES: Record<DbKind, string[]> = {
  mysql: ['BIGINT', 'INT', 'TINYINT(1)', 'DECIMAL(18,2)', 'DOUBLE', 'VARCHAR(64)', 'VARCHAR(255)', 'CHAR(32)', 'TEXT', 'LONGTEXT', 'DATE', 'DATETIME', 'TIMESTAMP', 'JSON', 'BLOB'],
  dm: ['BIGINT', 'INT', 'BIT', 'DECIMAL(18,2)', 'DOUBLE', 'VARCHAR(64)', 'VARCHAR(255)', 'CHAR(32)', 'TEXT', 'CLOB', 'DATE', 'DATETIME', 'TIMESTAMP', 'BLOB'],
  kingbase: ['BIGINT', 'INT', 'BOOLEAN', 'NUMERIC(18,2)', 'DOUBLE PRECISION', 'VARCHAR(64)', 'VARCHAR(255)', 'CHAR(32)', 'TEXT', 'DATE', 'TIMESTAMP', 'JSONB', 'BYTEA', 'UUID'],
  xugu: ['BIGINT', 'INT', 'TINYINT', 'BOOLEAN', 'NUMERIC(18,2)', 'FLOAT', 'DOUBLE', 'VARCHAR(64)', 'VARCHAR(255)', 'CHAR(32)', 'CLOB', 'BLOB', 'DATE', 'DATETIME', 'GUID'],
}

function makeEmptyTable(kind: DbKind, schema?: string): TableMeta {
  return {
    kind,
    catalog: kind === 'mysql' ? schema : undefined,
    schema: kind === 'mysql' ? undefined : schema,
    name: 'new_table',
    comment: '',
    columns: [
      {
        name: 'id',
        ordinal: 1,
        type: { name: 'bigint', raw: 'BIGINT' },
        nullable: false,
        defaultExpr: null,
        autoIncrement: true,
        comment: '主键 ID',
      },
    ],
    primaryKey: { name: kind === 'mysql' ? 'PRIMARY' : 'pk_new_table', columns: ['id'] },
    indexes: [],
    foreignKeys: [],
    checks: [],
    extra: kind === 'mysql' ? { engine: 'InnoDB', collation: 'utf8mb4_general_ci' } : {},
  }
}

export function TableDesignerView({ profile, session, schema, tableName, onSaved, onNotify }: TableDesignerViewProps) {
  const isNew = !tableName
  const [original, setOriginal] = useState<TableMeta | null>(null)
  const [draft, setDraft] = useState<TableMeta>(() => makeEmptyTable(profile.kind, schema))
  const [subtab, setSubtab] = useState<'cols' | 'indexes' | 'fks' | 'options'>('cols')
  const [previewSql, setPreviewSql] = useState<string[] | null>(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!session || isNew) {
      setOriginal(null)
      setDraft(makeEmptyTable(profile.kind, schema))
      return
    }
    setErr('')
    bridge
      .readTable(session.sessionId, { catalog: schema, schema, name: tableName! })
      .then(meta => {
        setOriginal(structuredClone(meta))
        setDraft(structuredClone(meta))
      })
      .catch(e => setErr(e?.message || String(e)))
  }, [session?.sessionId, schema, tableName])

  function updateCol(idx: number, patch: Partial<ColumnMeta>) {
    setDraft(prev => {
      const cols = [...prev.columns]
      cols[idx] = { ...cols[idx], ...patch }
      return { ...prev, columns: cols }
    })
  }

  function togglePk(colName: string) {
    setDraft(prev => {
      const cur = prev.primaryKey?.columns || []
      const has = cur.includes(colName)
      const nextCols = has ? cur.filter(c => c !== colName) : [...cur, colName]
      return { ...prev, primaryKey: nextCols.length ? { name: prev.primaryKey?.name || `pk_${prev.name}`, columns: nextCols } : null }
    })
  }

  function addCol() {
    setDraft(prev => ({
      ...prev,
      columns: [
        ...prev.columns,
        {
          name: `col_${prev.columns.length + 1}`,
          ordinal: prev.columns.length + 1,
          type: { name: 'varchar', length: 64, raw: 'VARCHAR(64)' },
          nullable: true,
          defaultExpr: null,
          autoIncrement: false,
          comment: '',
        },
      ],
    }))
  }

  function parseRawType(raw: string) {
    const clean = raw.trim()
    const m = /^([a-zA-Z0-9_ ]+?)(?:\(([^)]+)\))?(\s+unsigned)?$/i.exec(clean)
    if (!m) return { name: clean.toLowerCase(), raw: clean }
    const name = m[1].trim().toLowerCase()
    const unsigned = !!m[3]
    const args = m[2]?.split(',').map(x => Number(x.trim()))
    const isDec = /^(decimal|numeric|number|dec)$/.test(name)
    return {
      name,
      length: !isDec && args?.[0] ? args[0] : undefined,
      precision: isDec && args?.[0] ? args[0] : undefined,
      scale: isDec && args?.[1] != null ? args[1] : undefined,
      unsigned,
      raw: clean,
    }
  }

  async function refreshPreview() {
    setErr('')
    try {
      const stmts = isNew || !original
        ? await bridge.previewCreateTable(draft, profile.kind, schema)
        : await bridge.previewAlterTable(original, draft, profile.kind, schema)
      setPreviewSql(stmts)
    } catch (e: any) {
      setErr(e?.message || String(e))
    }
  }

  async function applyDdl() {
    if (!session) return
    setErr('')
    setBusy(true)
    try {
      const stmts =
        previewSql ??
        (isNew || !original
          ? await bridge.previewCreateTable(draft, profile.kind, schema)
          : await bridge.previewAlterTable(original, draft, profile.kind, schema))
      if (!stmts.length) {
        onNotify('结构未发生变化')
        return
      }
      await bridge.executeDdl(session.sessionId, stmts)
      setPreviewSql(null)
      onNotify(isNew ? `表 ${draft.name} 创建成功` : `表 ${draft.name} 结构已更新（${stmts.length} 条 DDL）`)
      onSaved(draft.name)
    } catch (e: any) {
      setErr(e?.message || String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="sql-workspace">
      <div className="term-toolbar" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div className="row" style={{ gap: 8 }}>
          <span className={`db-badge ${profile.kind}`}>{dbKindShort(profile.kind)}</span>
          <Tag tone={isNew ? 'green' : 'blue'}>{isNew ? '新建表' : '设计表'}</Tag>
          <input
            className="input-control mono"
            style={{ width: 200, height: 26, fontSize: 12.5 }}
            value={draft.name}
            onChange={e => setDraft(p => ({ ...p, name: e.target.value }))}
            placeholder="表名"
          />
          <input
            className="input-control"
            style={{ width: 220, height: 26, fontSize: 12.5 }}
            value={draft.comment || ''}
            onChange={e => setDraft(p => ({ ...p, comment: e.target.value }))}
            placeholder="表注释"
          />
        </div>
        <div className="row" style={{ gap: 6 }}>
          <button type="button" className="btn btn-sm" onClick={refreshPreview}><Eye size={13} /> 预览 SQL</button>
          <button type="button" className="btn btn-sm btn-primary" disabled={!session || profile.readOnly || busy} onClick={applyDdl}>
            <Play size={13} /> {isNew ? '执行建表' : '应用更改'}
          </button>
        </div>
      </div>

      <div className="subtabs" style={{ padding: '6px 12px', borderBottom: '1px solid var(--thin)' }}>
        <button type="button" className={`subtab-btn ${subtab === 'cols' ? 'active' : ''}`} onClick={() => setSubtab('cols')}>列 ({draft.columns.length})</button>
        <button type="button" className={`subtab-btn ${subtab === 'indexes' ? 'active' : ''}`} onClick={() => setSubtab('indexes')}>索引 ({draft.indexes.length})</button>
        <button type="button" className={`subtab-btn ${subtab === 'fks' ? 'active' : ''}`} onClick={() => setSubtab('fks')}>外键 ({draft.foreignKeys.length})</button>
        <button type="button" className={`subtab-btn ${subtab === 'options' ? 'active' : ''}`} onClick={() => setSubtab('options')}>选项与检查</button>
      </div>

      {err && <div style={{ padding: '8px 12px' }}><Notice tone="red">{err}</Notice></div>}

      <div className="work-scroll" style={{ padding: 12, flex: 1 }}>
        {subtab === 'cols' && (
          <div className="stack" style={{ gap: 8 }}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <button type="button" className="btn btn-sm" onClick={addCol}><Plus size={12} /> 添加列</button>
              <datalist id={`types-${profile.kind}`}>
                {COMMON_TYPES[profile.kind].map(t => <option key={t} value={t} />)}
              </datalist>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>列名</th>
                    <th>类型</th>
                    <th style={{ width: 64 }}>主键</th>
                    <th style={{ width: 64 }}>可空</th>
                    <th style={{ width: 64 }}>自增</th>
                    <th>默认值</th>
                    <th>注释</th>
                    <th style={{ width: 44 }} />
                  </tr>
                </thead>
                <tbody>
                  {draft.columns.map((c, idx) => (
                    <tr key={idx}>
                      <td><input className="input-control mono" style={{ height: 26, fontSize: 12 }} value={c.name} onChange={e => updateCol(idx, { name: e.target.value })} /></td>
                      <td>
                        <input
                          className="input-control mono"
                          list={`types-${profile.kind}`}
                          style={{ height: 26, fontSize: 12 }}
                          value={c.type.raw}
                          onChange={e => updateCol(idx, { type: parseRawType(e.target.value) })}
                        />
                      </td>
                      <td style={{ textAlign: 'center' }}>
                        <input type="checkbox" checked={!!draft.primaryKey?.columns.includes(c.name)} onChange={() => togglePk(c.name)} />
                      </td>
                      <td style={{ textAlign: 'center' }}>
                        <input type="checkbox" checked={c.nullable} onChange={e => updateCol(idx, { nullable: e.target.checked })} />
                      </td>
                      <td style={{ textAlign: 'center' }}>
                        <input type="checkbox" checked={c.autoIncrement} onChange={e => updateCol(idx, { autoIncrement: e.target.checked, nullable: e.target.checked ? false : c.nullable })} />
                      </td>
                      <td>
                        <input
                          className="input-control mono"
                          style={{ height: 26, fontSize: 12 }}
                          value={c.defaultExpr ?? ''}
                          onChange={e => updateCol(idx, { defaultExpr: e.target.value === '' ? null : e.target.value })}
                          placeholder="NULL / CURRENT_TIMESTAMP"
                        />
                      </td>
                      <td><input className="input-control" style={{ height: 26, fontSize: 12 }} value={c.comment || ''} onChange={e => updateCol(idx, { comment: e.target.value })} /></td>
                      <td>
                        <button
                          type="button"
                          className="icon-btn"
                          style={{ width: 26, height: 26 }}
                          onClick={() => setDraft(p => ({ ...p, columns: p.columns.filter((_, i) => i !== idx) }))}
                        >
                          <Trash2 size={13} className="red" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {subtab === 'indexes' && (
          <div className="stack" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn btn-sm"
              style={{ alignSelf: 'flex-start' }}
              onClick={() =>
                setDraft(p => ({
                  ...p,
                  indexes: [...p.indexes, { name: `idx_${p.name}_${p.indexes.length + 1}`, columns: p.columns[0] ? [{ name: p.columns[0].name }] : [], unique: false, primary: false }],
                }))
              }
            >
              <Plus size={12} /> 添加索引
            </button>
            <div className="table-wrap">
              <table>
                <thead><tr><th>索引名</th><th>列名（逗号分隔）</th><th style={{ width: 80 }}>唯一</th><th style={{ width: 44 }} /></tr></thead>
                <tbody>
                  {draft.indexes.map((ix: IndexMeta, i) => (
                    <tr key={i}>
                      <td>
                        <input
                          className="input-control mono"
                          style={{ height: 26, fontSize: 12 }}
                          value={ix.name}
                          onChange={e => setDraft(p => ({ ...p, indexes: p.indexes.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) }))}
                        />
                      </td>
                      <td>
                        <input
                          className="input-control mono"
                          style={{ height: 26, fontSize: 12 }}
                          value={ix.columns.map(c => c.name).join(', ')}
                          onChange={e =>
                            setDraft(p => ({
                              ...p,
                              indexes: p.indexes.map((x, j) => (j === i ? { ...x, columns: e.target.value.split(',').map(s => s.trim()).filter(Boolean).map(name => ({ name })) } : x)),
                            }))
                          }
                        />
                      </td>
                      <td style={{ textAlign: 'center' }}>
                        <input
                          type="checkbox"
                          checked={ix.unique}
                          onChange={e => setDraft(p => ({ ...p, indexes: p.indexes.map((x, j) => (j === i ? { ...x, unique: e.target.checked } : x)) }))}
                        />
                      </td>
                      <td>
                        <button type="button" className="icon-btn" onClick={() => setDraft(p => ({ ...p, indexes: p.indexes.filter((_, j) => j !== i) }))}>
                          <Trash2 size={13} className="red" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {subtab === 'fks' && (
          <div className="stack" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn btn-sm"
              style={{ alignSelf: 'flex-start' }}
              onClick={() =>
                setDraft(p => ({
                  ...p,
                  foreignKeys: [...p.foreignKeys, { name: `fk_${p.name}_${p.foreignKeys.length + 1}`, columns: [], refTable: '', refColumns: [], onDelete: 'RESTRICT', onUpdate: 'CASCADE' }],
                }))
              }
            >
              <Plus size={12} /> 添加外键
            </button>
            <div className="table-wrap">
              <table>
                <thead><tr><th>外键名</th><th>本表列</th><th>引用表</th><th>引用列</th><th>ON DELETE</th><th style={{ width: 44 }} /></tr></thead>
                <tbody>
                  {draft.foreignKeys.map((fk: ForeignKeyMeta, i) => (
                    <tr key={i}>
                      <td><input className="input-control mono" style={{ height: 26, fontSize: 12 }} value={fk.name} onChange={e => setDraft(p => ({ ...p, foreignKeys: p.foreignKeys.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) }))} /></td>
                      <td><input className="input-control mono" style={{ height: 26, fontSize: 12 }} value={fk.columns.join(', ')} onChange={e => setDraft(p => ({ ...p, foreignKeys: p.foreignKeys.map((x, j) => (j === i ? { ...x, columns: e.target.value.split(',').map(s => s.trim()).filter(Boolean) } : x)) }))} /></td>
                      <td><input className="input-control mono" style={{ height: 26, fontSize: 12 }} value={fk.refTable} onChange={e => setDraft(p => ({ ...p, foreignKeys: p.foreignKeys.map((x, j) => (j === i ? { ...x, refTable: e.target.value } : x)) }))} /></td>
                      <td><input className="input-control mono" style={{ height: 26, fontSize: 12 }} value={fk.refColumns.join(', ')} onChange={e => setDraft(p => ({ ...p, foreignKeys: p.foreignKeys.map((x, j) => (j === i ? { ...x, refColumns: e.target.value.split(',').map(s => s.trim()).filter(Boolean) } : x)) }))} /></td>
                      <td>
                        <select className="select-control" style={{ height: 26, fontSize: 12 }} value={fk.onDelete || 'RESTRICT'} onChange={e => setDraft(p => ({ ...p, foreignKeys: p.foreignKeys.map((x, j) => (j === i ? { ...x, onDelete: e.target.value } : x)) }))}>
                          <option value="RESTRICT">RESTRICT</option>
                          <option value="CASCADE">CASCADE</option>
                          <option value="SET NULL">SET NULL</option>
                          <option value="NO ACTION">NO ACTION</option>
                        </select>
                      </td>
                      <td><button type="button" className="icon-btn" onClick={() => setDraft(p => ({ ...p, foreignKeys: p.foreignKeys.filter((_, j) => j !== i) }))}><Trash2 size={13} className="red" /></button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {subtab === 'options' && (
          <div className="stack" style={{ gap: 12, maxWidth: 680 }}>
            {profile.kind === 'mysql' && (
              <div className="grid-2">
                <label className="field">
                  <span className="field-label">存储引擎</span>
                  <select className="select-control" value={String(draft.extra?.engine || 'InnoDB')} onChange={e => setDraft(p => ({ ...p, extra: { ...p.extra, engine: e.target.value } }))}>
                    <option value="InnoDB">InnoDB</option>
                    <option value="MyISAM">MyISAM</option>
                    <option value="MEMORY">MEMORY</option>
                  </select>
                </label>
                <label className="field">
                  <span className="field-label">排序规则</span>
                  <input className="input-control mono" value={String(draft.extra?.collation || 'utf8mb4_general_ci')} onChange={e => setDraft(p => ({ ...p, extra: { ...p.extra, collation: e.target.value } }))} />
                </label>
              </div>
            )}
            <div className="stack" style={{ gap: 8 }}>
              <div className="between">
                <strong>CHECK 检查约束</strong>
                <button type="button" className="btn btn-sm" onClick={() => setDraft(p => ({ ...p, checks: [...p.checks, { name: `chk_${p.name}_${p.checks.length + 1}`, expr: '' }] }))}>
                  <Plus size={12} /> 添加约束
                </button>
              </div>
              {draft.checks.map((ck, i) => (
                <div key={i} className="row" style={{ gap: 8 }}>
                  <input className="input-control mono" style={{ width: 200 }} value={ck.name} onChange={e => setDraft(p => ({ ...p, checks: p.checks.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) }))} />
                  <input className="input-control mono" style={{ flex: 1 }} placeholder="例如：amount >= 0" value={ck.expr} onChange={e => setDraft(p => ({ ...p, checks: p.checks.map((x, j) => (j === i ? { ...x, expr: e.target.value } : x)) }))} />
                  <button type="button" className="icon-btn" onClick={() => setDraft(p => ({ ...p, checks: p.checks.filter((_, j) => j !== i) }))}><Trash2 size={13} className="red" /></button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {previewSql && (
        <div style={{ borderTop: '1px solid var(--line)', padding: 12, background: 'var(--surface)' }}>
          <div className="between" style={{ marginBottom: 6 }}>
            <strong style={{ fontSize: 12.5 }}>DDL 预览（{previewSql.length} 条）</strong>
            <button type="button" className="btn btn-sm" onClick={() => setPreviewSql(null)}>收起</button>
          </div>
          <pre className="inspector-ddl" style={{ maxHeight: 180 }}>
            {previewSql.length ? previewSql.map(s => `${s};`).join('\n\n') : '-- 与当前数据库结构完全一致，无变更语句'}
          </pre>
        </div>
      )}
    </div>
  )
}
