import React, { useEffect, useState } from 'react'
import { Archive, ArrowRight, DatabaseBackup, Diff, Play, Upload } from 'lucide-react'
import { bridge, type LiveSessionInfo, type StoredConnection } from '../platform/bridge.ts'
import { Notice, Tag } from '../components/UiPrimitives.tsx'

interface ToolsViewProps {
  connections: StoredConnection[]
  sessions: Record<string, LiveSessionInfo>
  initialTab?: 'data-compare' | 'backup'
  onNotify: (msg: string) => void
}

export function ToolsView({ connections, sessions, initialTab = 'data-compare', onNotify }: ToolsViewProps) {
  const openProfiles = connections.filter(c => !!sessions[c.id])
  const [tab, setTab] = useState<'data-compare' | 'backup'>(initialTab)

  // Data compare state (D17)
  const [srcId, setSrcId] = useState(openProfiles[0]?.id || '')
  const [dstId, setDstId] = useState(openProfiles[1]?.id || openProfiles[0]?.id || '')
  const [srcTable, setSrcTable] = useState('')
  const [dstTable, setDstTable] = useState('')
  const [dcResult, setDcResult] = useState<any | null>(null)
  const [dcErr, setDcErr] = useState('')

  // Backup / restore state (D18)
  const [bkId, setBkId] = useState(openProfiles[0]?.id || '')
  const [bkTables, setBkTables] = useState<string[]>([])
  const [bkSelected, setBkSelected] = useState<Set<string>>(new Set())
  const [includeDrop, setIncludeDrop] = useState(true)
  const [includeSchema, setIncludeSchema] = useState(true)
  const [includeData, setIncludeData] = useState(true)
  const [includeViews, setIncludeViews] = useState(true)
  const [stopOnError, setStopOnError] = useState(false)
  const [bkProgress, setBkProgress] = useState('')
  const [bkErr, setBkErr] = useState('')
  const [restoreRes, setRestoreRes] = useState<any | null>(null)

  useEffect(() => {
    return bridge.onEvent(evt => {
      if (evt?.type === 'backup-progress') setBkProgress(evt.message || '')
    })
  }, [])

  async function runDataCompare() {
    setDcErr('')
    const srcSess = sessions[srcId]
    const dstSess = sessions[dstId]
    if (!srcSess || !dstSess || !srcTable.trim()) {
      setDcErr('请选择源/目标会话并填写表名')
      return
    }
    try {
      const targetTable = dstTable.trim() || srcTable.trim()
      const srcMeta = await bridge.readTable(srcSess.sessionId, {
        catalog: srcSess.activeDatabase,
        schema: srcSess.kind === 'mysql' ? srcSess.activeDatabase : srcSess.activeSchema,
        name: srcTable.trim(),
      })
      const pkCols = srcMeta.primaryKey?.columns || []
      if (!pkCols.length) {
        setDcErr('源表没有主键，无法按主键比较数据')
        return
      }
      const res = await bridge.compareTableData({
        srcSessionId: srcSess.sessionId,
        srcSchema: srcSess.kind === 'mysql' ? srcSess.activeDatabase : srcSess.activeSchema,
        srcTable: srcTable.trim(),
        dstSessionId: dstSess.sessionId,
        dstSchema: dstSess.kind === 'mysql' ? dstSess.activeDatabase : dstSess.activeSchema,
        dstTable: targetTable,
        pkColumns: pkCols,
        columns: srcMeta.columns.map(c => c.name),
      })
      setDcResult(res)
    } catch (e: any) {
      setDcErr(e?.message || String(e))
    }
  }

  async function loadBackupTables() {
    const s = sessions[bkId]
    if (!s) return
    const objs = await bridge.listObjects(s.sessionId, {
      catalog: s.activeDatabase,
      schema: s.kind === 'mysql' ? undefined : s.activeSchema,
      type: 'table',
    })
    const names = objs.map(o => o.name)
    setBkTables(names)
    setBkSelected(new Set(names))
  }

  async function runBackup() {
    const s = sessions[bkId]
    if (!s || !bkSelected.size) return
    setBkErr('')
    const fp = await bridge.saveFileDialog({
      title: '导出逻辑备份 SQL 文件',
      defaultPath: `${s.activeDatabase || s.activeSchema || s.kind}-backup.sql`,
      filters: [{ name: 'SQL', extensions: ['sql'] }],
    })
    if (!fp) return
    try {
      const res = await bridge.backupExport({
        sessionId: s.sessionId,
        catalog: s.activeDatabase,
        schema: s.activeSchema,
        tableNames: [...bkSelected],
        filePath: fp,
        includeDrop,
        includeSchema,
        includeData,
        includeViews,
      })
      onNotify(`备份完成：${res.tableCount} 张表，${res.rowCount} 行 → ${res.filePath}`)
    } catch (e: any) {
      setBkErr(e?.message || String(e))
    }
  }

  async function runRestore() {
    const s = sessions[bkId]
    if (!s) return
    setBkErr('')
    const fp = await bridge.openFileDialog({ title: '选择要还原的 SQL 文件', filters: [{ name: 'SQL', extensions: ['sql'] }] })
    if (!fp) return
    try {
      const res = await bridge.backupRestore({ sessionId: s.sessionId, filePath: fp, stopOnError })
      setRestoreRes(res)
      onNotify(`还原结束：成功 ${res.ok}，失败 ${res.failed}`)
    } catch (e: any) {
      setBkErr(e?.message || String(e))
    }
  }

  return (
    <div className="work-scroll stack" style={{ padding: 16, gap: 14 }}>
      <div className="page-head">
        <div>
          <h2 className="page-title">数据比较与备份还原</h2>
          <div className="page-hint">按主键比较两表数据差异并生成 INSERT / UPDATE / DELETE 同步脚本，或对库表执行逻辑 SQL 备份与还原。</div>
        </div>
      </div>

      <div className="subtabs">
        <button type="button" className={`subtab-btn ${tab === 'data-compare' ? 'active' : ''}`} onClick={() => setTab('data-compare')}>
          <Diff size={13} style={{ verticalAlign: '-2px', marginRight: 4 }} />数据比较与同步
        </button>
        <button type="button" className={`subtab-btn ${tab === 'backup' ? 'active' : ''}`} onClick={() => setTab('backup')}>
          <DatabaseBackup size={13} style={{ verticalAlign: '-2px', marginRight: 4 }} />逻辑备份与还原
        </button>
      </div>

      {tab === 'data-compare' && (
        <div className="stack" style={{ gap: 12 }}>
          <div className="card row" style={{ gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}>
            <label className="field" style={{ flex: 1 }}>
              <span className="field-label">源连接</span>
              <select className="select-control" value={srcId} onChange={e => setSrcId(e.target.value)}>
                <option value="">选择源会话…</option>
                {openProfiles.map(p => <option key={p.id} value={p.id}>{p.name} ({p.kind})</option>)}
              </select>
            </label>
            <label className="field" style={{ width: 170 }}>
              <span className="field-label">源表名</span>
              <input className="input-control mono" value={srcTable} onChange={e => setSrcTable(e.target.value)} placeholder="t_customer" />
            </label>
            <ArrowRight size={16} className="dim" style={{ marginBottom: 8 }} />
            <label className="field" style={{ flex: 1 }}>
              <span className="field-label">目标连接</span>
              <select className="select-control" value={dstId} onChange={e => setDstId(e.target.value)}>
                <option value="">选择目标会话…</option>
                {openProfiles.map(p => <option key={p.id} value={p.id}>{p.name} ({p.kind})</option>)}
              </select>
            </label>
            <label className="field" style={{ width: 170 }}>
              <span className="field-label">目标表名</span>
              <input className="input-control mono" value={dstTable} onChange={e => setDstTable(e.target.value)} placeholder={srcTable || '同源表名'} />
            </label>
            <button type="button" className="btn btn-primary" onClick={runDataCompare}>开始比较</button>
          </div>

          {dcErr && <Notice tone="red">{dcErr}</Notice>}

          {dcResult && (
            <div className="stack" style={{ gap: 12 }}>
              <div className="grid-4">
                <div className="stat-box"><div className="stat-label">完全一致</div><div className="stat-val">{dcResult.summary.equal}</div></div>
                <div className="stat-box"><div className="stat-label">需新增 (INSERT)</div><div className="stat-val green">{dcResult.summary.insert}</div></div>
                <div className="stat-box"><div className="stat-label">需更新 (UPDATE)</div><div className="stat-val amber">{dcResult.summary.update}</div></div>
                <div className="stat-box"><div className="stat-label">需删除 (DELETE)</div><div className="stat-val red">{dcResult.summary.delete}</div></div>
              </div>
              <div className="card stack" style={{ gap: 8 }}>
                <div className="between">
                  <strong>同步 SQL（{dcResult.diffs.length} 条）</strong>
                  <div className="row" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        const script = dcResult.diffs.map((d: any) => `${d.sql};`).join('\n')
                        navigator.clipboard.writeText(script).catch(() => {})
                        onNotify('已复制同步 SQL')
                      }}
                    >
                      复制 SQL
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      disabled={!sessions[dstId] || !dcResult.diffs.length}
                      onClick={async () => {
                        const dst = sessions[dstId]
                        if (!dst) return
                        const res = await bridge.executeSync(dst.sessionId, dcResult.diffs.map((d: any) => d.sql))
                        onNotify(`执行完毕：成功 ${res.logs.length - res.failed}，失败 ${res.failed}`)
                      }}
                    >
                      <Play size={12} /> 执行同步
                    </button>
                  </div>
                </div>
                <pre className="inspector-ddl" style={{ maxHeight: 280 }}>
                  {dcResult.diffs.length ? dcResult.diffs.map((d: any) => `${d.sql};`).join('\n') : '-- 数据完全一致'}
                </pre>
              </div>
            </div>
          )}
        </div>
      )}

      {tab === 'backup' && (
        <div className="stack" style={{ gap: 12 }}>
          <div className="card stack" style={{ gap: 10 }}>
            <div className="row" style={{ gap: 10, alignItems: 'flex-end' }}>
              <label className="field" style={{ flex: 1 }}>
                <span className="field-label">目标会话</span>
                <select className="select-control" value={bkId} onChange={e => setBkId(e.target.value)}>
                  <option value="">选择已连接会话…</option>
                  {openProfiles.map(p => <option key={p.id} value={p.id}>{p.name} ({p.kind})</option>)}
                </select>
              </label>
              <button type="button" className="btn" onClick={loadBackupTables}>读取表清单</button>
              <button type="button" className="btn btn-primary" disabled={!bkSelected.size} onClick={runBackup}>
                <Archive size={14} /> 导出 SQL 备份
              </button>
              <button type="button" className="btn" disabled={!sessions[bkId]} onClick={runRestore}>
                <Upload size={14} /> 从 SQL 还原
              </button>
            </div>
            <div className="row" style={{ gap: 16, flexWrap: 'wrap' }}>
              <label className="checkbox-label"><input type="checkbox" checked={includeDrop} onChange={e => setIncludeDrop(e.target.checked)} />包含 DROP TABLE</label>
              <label className="checkbox-label"><input type="checkbox" checked={includeSchema} onChange={e => setIncludeSchema(e.target.checked)} />包含表结构</label>
              <label className="checkbox-label"><input type="checkbox" checked={includeData} onChange={e => setIncludeData(e.target.checked)} />包含数据</label>
              <label className="checkbox-label"><input type="checkbox" checked={includeViews} onChange={e => setIncludeViews(e.target.checked)} />包含视图</label>
              <label className="checkbox-label"><input type="checkbox" checked={stopOnError} onChange={e => setStopOnError(e.target.checked)} />还原遇错即停</label>
            </div>
            {bkTables.length > 0 && (
              <div className="grid-3">
                {bkTables.map(name => (
                  <label key={name} className="checkbox-label mono">
                    <input
                      type="checkbox"
                      checked={bkSelected.has(name)}
                      onChange={e => {
                        setBkSelected(prev => {
                          const next = new Set(prev)
                          if (e.target.checked) next.add(name)
                          else next.delete(name)
                          return next
                        })
                      }}
                    />
                    {name}
                  </label>
                ))}
              </div>
            )}
            {bkProgress && <div className="dim mono" style={{ fontSize: 12 }}>{bkProgress}</div>}
          </div>

          {bkErr && <Notice tone="red">{bkErr}</Notice>}
          {restoreRes && (
            <div className="card stack" style={{ gap: 6 }}>
              <div className="row" style={{ gap: 8 }}>
                <Tag tone={restoreRes.failed ? 'amber' : 'green'}>还原完成</Tag>
                <span>共 {restoreRes.total} 条语句 · 成功 {restoreRes.ok} · 失败 {restoreRes.failed}</span>
              </div>
              {restoreRes.errors?.slice(0, 10).map((e: any, i: number) => (
                <div key={i} className="red mono" style={{ fontSize: 12 }}>第 {e.line} 行：{e.error}</div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
