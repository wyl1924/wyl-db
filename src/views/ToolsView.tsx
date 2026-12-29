import React, { useEffect, useMemo, useState } from 'react'
import { Archive, ArrowRight, ChevronDown, ChevronRight, DatabaseBackup, Diff, Filter, Loader2, Play, Upload } from 'lucide-react'
import { bridge, type LiveSessionInfo, type StoredConnection } from '../platform/bridge.ts'
import { Notice, Tag } from '../components/UiPrimitives.tsx'

interface ToolsViewProps {
  connections: StoredConnection[]
  sessions: Record<string, LiveSessionInfo>
  initialTab?: 'data-compare' | 'backup'
  onNotify: (msg: string) => void
}

interface TableDiffEntry {
  key: string
  srcTable: string
  dstTable: string | null
  status: 'equal' | 'diff' | 'skipped'
  skipReason?: string
  truncated: boolean
  columns: string[]
  pkColumns: string[]
  summary: { srcCount: number; dstCount: number; equal: number; insert: number; update: number; delete: number }
  diffs: Array<{ pkKey: string; status: 'insert' | 'update' | 'delete'; sql: string }>
}

interface DbCompareResult {
  summary: {
    totalTables: number
    comparedTables: number
    equalTables: number
    diffTables: number
    skippedTables: number
    truncatedTables: number
    equalRows: number
    insert: number
    update: number
    delete: number
    totalDiffSql: number
    maxRows: number
  }
  tables: TableDiffEntry[]
}

function buildGroupedSql(diffs: TableDiffEntry['diffs'], filter: 'all' | 'insert' | 'update' | 'delete' = 'all'): string {
  const sections: Array<{ status: 'insert' | 'update' | 'delete'; label: string }> = [
    { status: 'insert', label: '新增 (INSERT)' },
    { status: 'update', label: '更新 (UPDATE)' },
    { status: 'delete', label: '删除 (DELETE)' },
  ]
  const parts: string[] = []
  for (const sec of sections) {
    if (filter !== 'all' && filter !== sec.status) continue
    const list = diffs.filter(d => d.status === sec.status)
    if (!list.length) continue
    parts.push(`-- === ${sec.label}: ${list.length} 条 ===`)
    for (const d of list) parts.push(`${d.sql};`)
  }
  return parts.join('\n')
}

function buildBatchSql(tables: TableDiffEntry[]): string {
  return tables
    .filter(t => t.diffs.length > 0)
    .map(t => {
      const target = t.dstTable && t.dstTable !== t.srcTable ? `${t.srcTable} → ${t.dstTable}` : t.srcTable
      return `-- ########## 表: ${target} (+${t.summary.insert} ~${t.summary.update} -${t.summary.delete}) ##########\n${buildGroupedSql(t.diffs, 'all')}`
    })
    .join('\n\n')
}

function defaultNamespace(sess?: LiveSessionInfo): string {
  if (!sess) return ''
  return sess.levels.hasSchema ? sess.activeSchema : sess.activeDatabase
}

export function ToolsView({ connections, sessions, initialTab = 'data-compare', onNotify }: ToolsViewProps) {
  const openProfiles = connections.filter(c => !!sessions[c.id])
  const [tab, setTab] = useState<'data-compare' | 'backup'>(initialTab)

  // Data compare state (D17 - database & optional table selection)
  const [srcId, setSrcId] = useState(openProfiles[0]?.id || '')
  const [dstId, setDstId] = useState(openProfiles[1]?.id || openProfiles[0]?.id || '')
  const [srcNamespaces, setSrcNamespaces] = useState<string[]>([])
  const [dstNamespaces, setDstNamespaces] = useState<string[]>([])
  const [srcNs, setSrcNs] = useState('')
  const [dstNs, setDstNs] = useState('')
  const [srcTables, setSrcTables] = useState<string[]>([])
  const [srcTable, setSrcTable] = useState('')
  const [dstTable, setDstTable] = useState('')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [tableFilter, setTableFilter] = useState('')
  const [selectedSrcTables, setSelectedSrcTables] = useState<Set<string>>(new Set())
  const [ignoreCase, setIgnoreCase] = useState(true)
  const [maxRows, setMaxRows] = useState(5000)
  const [dcRunning, setDcRunning] = useState(false)
  const [dcProgress, setDcProgress] = useState('')
  const [dcResult, setDcResult] = useState<DbCompareResult | null>(null)
  const [selectedTableKey, setSelectedTableKey] = useState('')
  const [checkedTableKeys, setCheckedTableKeys] = useState<Set<string>>(new Set())
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set())
  const [showEqualTables, setShowEqualTables] = useState(false)
  const [sqlFilter, setSqlFilter] = useState<'all' | 'insert' | 'update' | 'delete'>('all')
  const [dcExecLogs, setDcExecLogs] = useState<Array<{ sql: string; ok: boolean; skipped?: boolean; error?: string; durationMs?: number }> | null>(null)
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

  const srcSess = sessions[srcId]
  const dstSess = sessions[dstId]
  const dstProfile = connections.find(c => c.id === dstId)

  useEffect(() => {
    return bridge.onEvent(evt => {
      if (evt?.type === 'backup-progress') setBkProgress(evt.message || '')
      else if (evt?.type === 'data-compare-progress') {
        setDcProgress(`正在比较 (${evt.index}/${evt.total})：${evt.table}`)
      }
    })
  }, [])

  // Load source catalogs/schemas when source session changes
  useEffect(() => {
    if (!srcSess) {
      setSrcNamespaces([])
      setSrcNs('')
      return
    }
    let cancelled = false
    const fallback = defaultNamespace(srcSess)
    setSrcNs(fallback)
    setSrcTable('')
    setDstTable('')
    setSelectedSrcTables(new Set())
    ;(async () => {
      const list = srcSess.levels.hasSchema
        ? await bridge.listSchemas(srcSess.sessionId, srcSess.activeDatabase).catch(() => [])
        : await bridge.listCatalogs(srcSess.sessionId).catch(() => [])
      if (cancelled) return
      const merged = fallback && !list.includes(fallback) ? [fallback, ...list] : list
      setSrcNamespaces(merged)
      if (!fallback && merged[0]) setSrcNs(merged[0])
    })()
    return () => {
      cancelled = true
    }
  }, [srcSess?.sessionId])

  // Load destination catalogs/schemas when destination session changes
  useEffect(() => {
    if (!dstSess) {
      setDstNamespaces([])
      setDstNs('')
      return
    }
    let cancelled = false
    const fallback = defaultNamespace(dstSess)
    setDstNs(fallback)
    ;(async () => {
      const list = dstSess.levels.hasSchema
        ? await bridge.listSchemas(dstSess.sessionId, dstSess.activeDatabase).catch(() => [])
        : await bridge.listCatalogs(dstSess.sessionId).catch(() => [])
      if (cancelled) return
      const merged = fallback && !list.includes(fallback) ? [fallback, ...list] : list
      setDstNamespaces(merged)
      if (!fallback && merged[0]) setDstNs(merged[0])
    })()
    return () => {
      cancelled = true
    }
  }, [dstSess?.sessionId])

  // Load source tables when source namespace changes
  useEffect(() => {
    if (!srcSess || !srcNs) {
      setSrcTables([])
      return
    }
    let cancelled = false
    setSrcTable('')
    setDstTable('')
    setSelectedSrcTables(new Set())
    ;(async () => {
      const objs = await bridge
        .listObjects(srcSess.sessionId, {
          catalog: srcSess.kind === 'mysql' ? srcNs : srcSess.activeDatabase,
          schema: srcSess.kind === 'mysql' ? undefined : srcNs,
          type: 'table',
        })
        .catch(() => [])
      if (!cancelled) setSrcTables(objs.map(o => o.name))
    })()
    return () => {
      cancelled = true
    }
  }, [srcSess?.sessionId, srcNs])

  const effectiveSingleTable =
    selectedSrcTables.size === 1
      ? [...selectedSrcTables][0]
      : selectedSrcTables.size === 0 && srcTable.trim()
        ? srcTable.trim()
        : ''

  const filteredSrcTables = useMemo(() => {
    const q = tableFilter.trim().toLowerCase()
    if (!q) return srcTables
    return srcTables.filter(name => name.toLowerCase().includes(q))
  }, [srcTables, tableFilter])

  async function runDataCompare() {
    setDcErr('')
    setDcExecLogs(null)
    if (!srcSess || !dstSess) {
      setDcErr('请先选择源连接与目标连接')
      return
    }
    const sNs = srcNs || defaultNamespace(srcSess)
    const dNs = dstNs || defaultNamespace(dstSess)
    const tableNames = selectedSrcTables.size > 0 ? [...selectedSrcTables] : srcTable.trim() ? [srcTable.trim()] : undefined
    const dstTableOverride = tableNames?.length === 1 && dstTable.trim() ? dstTable.trim() : undefined

    setDcRunning(true)
    setDcProgress('正在读取表清单…')
    try {
      const res: DbCompareResult = await bridge.compareDatabaseData({
        srcSessionId: srcSess.sessionId,
        srcCatalog: srcSess.kind === 'mysql' ? sNs : srcSess.activeDatabase,
        srcSchema: srcSess.kind === 'mysql' ? undefined : sNs,
        dstSessionId: dstSess.sessionId,
        dstCatalog: dstSess.kind === 'mysql' ? dNs : dstSess.activeDatabase,
        dstSchema: dstSess.kind === 'mysql' ? undefined : dNs,
        tableNames,
        dstTableOverride,
        ignoreCase,
        maxRows,
      })
      setDcResult(res)
      const diffKeys = new Set(res.tables.filter(t => t.status === 'diff').map(t => t.key))
      setCheckedTableKeys(diffKeys)
      setSqlFilter('all')
      const first = res.tables.find(t => t.status === 'diff') || res.tables.find(t => t.status === 'skipped') || res.tables[0]
      setSelectedTableKey(first?.key || '')
      if (res.summary.diffTables === 0 && res.summary.equalTables > 0) {
        setShowEqualTables(true)
      }
    } catch (e: any) {
      setDcErr(e?.message || String(e))
    } finally {
      setDcRunning(false)
      setDcProgress('')
    }
  }

  const groupedTables = useMemo(() => {
    if (!dcResult) return []
    const groups: Array<{ status: 'diff' | 'skipped' | 'equal'; label: string; tone: 'amber' | 'gray' | 'green'; items: TableDiffEntry[] }> = [
      { status: 'diff', label: '有差异', tone: 'amber', items: [] },
      { status: 'skipped', label: '已跳过', tone: 'gray', items: [] },
      { status: 'equal', label: '完全一致', tone: 'green', items: [] },
    ]
    const byStatus = new Map(groups.map(g => [g.status, g]))
    for (const t of dcResult.tables) {
      if (t.status === 'equal' && !showEqualTables) continue
      byStatus.get(t.status)?.items.push(t)
    }
    return groups.filter(g => g.items.length > 0)
  }, [dcResult, showEqualTables])

  const activeTable = dcResult?.tables.find(t => t.key === selectedTableKey) || null
  const checkedDiffTables = useMemo(
    () => (dcResult ? dcResult.tables.filter(t => t.status === 'diff' && checkedTableKeys.has(t.key)) : []),
    [dcResult, checkedTableKeys],
  )
  const checkedSqlCount = useMemo(() => checkedDiffTables.reduce((n, t) => n + t.diffs.length, 0), [checkedDiffTables])

  async function executeStatements(stmts: string[], label: string) {
    if (!dstSess || !stmts.length) return
    try {
      const res = await bridge.executeSync(dstSess.sessionId, stmts)
      setDcExecLogs(res.logs)
      onNotify(`${label}执行完毕：成功 ${res.logs.length - res.failed}，失败 ${res.failed}`)
    } catch (e: any) {
      setDcErr(e?.message || String(e))
    }
  }

  function toggleGroupChecked(items: TableDiffEntry[], checked: boolean) {
    setCheckedTableKeys(prev => {
      const next = new Set(prev)
      for (const it of items) {
        if (checked) next.add(it.key)
        else next.delete(it.key)
      }
      return next
    })
  }

  function toggleGroupCollapsed(status: string) {
    setCollapsedGroups(prev => {
      const next = new Set(prev)
      if (next.has(status)) next.delete(status)
      else next.add(status)
      return next
    })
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
          <div className="page-hint">按主键比较两库（或选定表）的数据差异并按表生成 INSERT / UPDATE / DELETE 同步脚本，或对库表执行逻辑 SQL 备份与还原。</div>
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
          <div className="card stack" style={{ gap: 10 }}>
            <div className="row" style={{ gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <label className="field" style={{ flex: 1, minWidth: 180 }}>
                <span className="field-label">源连接</span>
                <select className="select-control" value={srcId} onChange={e => setSrcId(e.target.value)}>
                  <option value="">选择源会话…</option>
                  {openProfiles.map(p => <option key={p.id} value={p.id}>{p.name} ({p.kind})</option>)}
                </select>
              </label>
              <label className="field" style={{ width: 170 }}>
                <span className="field-label">{srcSess?.levels.hasSchema ? '源模式' : '源库'}</span>
                <select className="select-control mono" value={srcNs} onChange={e => setSrcNs(e.target.value)} disabled={!srcSess}>
                  {!srcNamespaces.length && <option value="">{srcSess ? '加载中…' : '—'}</option>}
                  {srcNamespaces.map(ns => <option key={ns} value={ns}>{ns}</option>)}
                </select>
              </label>
              <ArrowRight size={16} className="dim" style={{ marginBottom: 8 }} />
              <label className="field" style={{ flex: 1, minWidth: 180 }}>
                <span className="field-label">目标连接</span>
                <select className="select-control" value={dstId} onChange={e => setDstId(e.target.value)}>
                  <option value="">选择目标会话…</option>
                  {openProfiles.map(p => <option key={p.id} value={p.id}>{p.name} ({p.kind})</option>)}
                </select>
              </label>
              <label className="field" style={{ width: 170 }}>
                <span className="field-label">{dstSess?.levels.hasSchema ? '目标模式' : '目标库'}</span>
                <select className="select-control mono" value={dstNs} onChange={e => setDstNs(e.target.value)} disabled={!dstSess}>
                  {!dstNamespaces.length && <option value="">{dstSess ? '加载中…' : '—'}</option>}
                  {dstNamespaces.map(ns => <option key={ns} value={ns}>{ns}</option>)}
                </select>
              </label>
              <button type="button" className="btn btn-primary" disabled={dcRunning} onClick={runDataCompare}>
                {dcRunning ? <Loader2 size={14} className="spin" /> : null}
                {dcRunning ? '比较中…' : '开始比较'}
              </button>
            </div>

            <div className="row" style={{ gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <label className="field" style={{ width: 220 }}>
                <span className="field-label">指定源表（可选）</span>
                <input
                  className="input-control mono"
                  list="dc-src-tables"
                  value={srcTable}
                  onChange={e => {
                    setSrcTable(e.target.value)
                    if (e.target.value.trim() && selectedSrcTables.size > 0) setSelectedSrcTables(new Set())
                  }}
                  placeholder={selectedSrcTables.size > 0 ? `已勾选 ${selectedSrcTables.size} 张表` : '留空 = 比较全部同名表'}
                />
                <datalist id="dc-src-tables">
                  {srcTables.map(t => <option key={t} value={t} />)}
                </datalist>
              </label>
              {effectiveSingleTable && (
                <label className="field" style={{ width: 190 }}>
                  <span className="field-label">目标表名（可选）</span>
                  <input
                    className="input-control mono"
                    value={dstTable}
                    onChange={e => setDstTable(e.target.value)}
                    placeholder={`默认同 ${effectiveSingleTable}`}
                  />
                </label>
              )}
              <label className="field" style={{ width: 120 }}>
                <span className="field-label">单表行数上限</span>
                <select className="select-control mono" value={maxRows} onChange={e => setMaxRows(Number(e.target.value))}>
                  <option value={5000}>5,000 行</option>
                  <option value={10000}>10,000 行</option>
                  <option value={50000}>50,000 行</option>
                </select>
              </label>
              <button
                type="button"
                className={`btn ${selectedSrcTables.size > 0 ? 'btn-primary' : ''}`}
                disabled={!srcTables.length}
                onClick={() => setPickerOpen(v => !v)}
              >
                <Filter size={13} />
                {selectedSrcTables.size > 0 ? `已选表 (${selectedSrcTables.size}/${srcTables.length})` : `筛选表 (${srcTables.length})`}
              </button>
              <label className="checkbox-label" style={{ marginBottom: 7 }}>
                <input type="checkbox" checked={ignoreCase} onChange={e => setIgnoreCase(e.target.checked)} />
                忽略表名/列名大小写
              </label>
            </div>

            {pickerOpen && srcTables.length > 0 && (
              <div className="stack" style={{ gap: 8, paddingTop: 8, borderTop: '1px solid var(--thin)' }}>
                <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                  <input
                    className="input-control mono"
                    style={{ width: 220, height: 28, fontSize: 12 }}
                    placeholder="搜索表名…"
                    value={tableFilter}
                    onChange={e => setTableFilter(e.target.value)}
                  />
                  <button type="button" className="btn btn-sm" onClick={() => setSelectedSrcTables(new Set(filteredSrcTables))}>
                    全选当前 ({filteredSrcTables.length})
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => setSelectedSrcTables(new Set())}>
                    清空（恢复整库比较）
                  </button>
                </div>
                <div className="grid-3" style={{ maxHeight: 180, overflowY: 'auto', paddingRight: 4 }}>
                  {filteredSrcTables.map(name => (
                    <label key={name} className="checkbox-label mono" title={name} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      <input
                        type="checkbox"
                        checked={selectedSrcTables.has(name)}
                        onChange={e => {
                          setSrcTable('')
                          setSelectedSrcTables(prev => {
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
              </div>
            )}

            {dcProgress && <div className="dim mono" style={{ fontSize: 12 }}>{dcProgress}</div>}
          </div>

          {dcErr && <Notice tone="red">{dcErr}</Notice>}

          {dcResult && (
            <div className="stack" style={{ gap: 12 }}>
              <div className="grid-4">
                <div className="stat-box">
                  <div className="stat-label">差异表 / 已比对表</div>
                  <div className="stat-val">{dcResult.summary.diffTables} <span className="dim" style={{ fontSize: 14, fontWeight: 400 }}>/ {dcResult.summary.comparedTables}</span></div>
                </div>
                <div className="stat-box"><div className="stat-label">需新增 (INSERT)</div><div className="stat-val green">{dcResult.summary.insert}</div></div>
                <div className="stat-box"><div className="stat-label">需更新 (UPDATE)</div><div className="stat-val amber">{dcResult.summary.update}</div></div>
                <div className="stat-box"><div className="stat-label">需删除 (DELETE)</div><div className="stat-val red">{dcResult.summary.delete}</div></div>
              </div>

              {(dcResult.summary.skippedTables > 0 || dcResult.summary.truncatedTables > 0) && (
                <Notice tone="amber">
                  {dcResult.summary.skippedTables > 0 ? `已跳过 ${dcResult.summary.skippedTables} 张表（如无主键、目标缺表或仅目标库存在，可在左侧“已跳过”分组查看原因）。` : ''}
                  {dcResult.summary.truncatedTables > 0 ? `有 ${dcResult.summary.truncatedTables} 张表触达单表 ${dcResult.summary.maxRows.toLocaleString()} 行上限，结果可能不完整。` : ''}
                </Notice>
              )}

              <div className="card between" style={{ padding: '10px 16px' }}>
                <span style={{ fontSize: 13 }}>
                  已选 <strong>{checkedDiffTables.length}</strong> / {dcResult.summary.diffTables} 张差异表，共 <strong className="mono">{checkedSqlCount}</strong> 条同步 SQL
                  {dstProfile?.readOnly && <span className="dim">（目标连接为只读模式，仅可复制）</span>}
                </span>
                <div className="row" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!checkedSqlCount}
                    onClick={() => {
                      navigator.clipboard.writeText(buildBatchSql(checkedDiffTables)).catch(() => {})
                      onNotify(`已复制 ${checkedDiffTables.length} 张表的 ${checkedSqlCount} 条同步 SQL`)
                    }}
                  >
                    复制已选 SQL
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    disabled={!dstSess || !!dstProfile?.readOnly || !checkedSqlCount}
                    onClick={() => {
                      const stmts = checkedDiffTables.flatMap(t => t.diffs.map(d => d.sql))
                      executeStatements(stmts, `批量同步（${checkedDiffTables.length} 张表）`)
                    }}
                  >
                    <Play size={12} /> 执行已选同步 ({checkedSqlCount})
                  </button>
                </div>
              </div>

              <div className="row" style={{ gap: 12, alignItems: 'stretch', minHeight: 340 }}>
                <div className="card" style={{ width: 330, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 500, overflow: 'hidden' }}>
                  <div className="between" style={{ flexShrink: 0 }}>
                    <strong style={{ fontSize: 12.5 }}>表对比结果 ({dcResult.tables.length})</strong>
                    <label className="checkbox-label" style={{ fontSize: 11.5 }}>
                      <input type="checkbox" checked={showEqualTables} onChange={e => setShowEqualTables(e.target.checked)} />
                      显示一致 ({dcResult.summary.equalTables})
                    </label>
                  </div>
                  <div style={{ flex: '1 1 auto', minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {groupedTables.map(group => {
                      const collapsed = collapsedGroups.has(group.status)
                      const checkedCount = group.items.reduce((n, it) => n + (checkedTableKeys.has(it.key) ? 1 : 0), 0)
                      const allChecked = checkedCount === group.items.length
                      const someChecked = checkedCount > 0 && !allChecked
                      return (
                        <div key={group.status} style={{ display: 'flex', flexDirection: 'column', gap: 2, flexShrink: 0 }}>
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 6,
                              padding: '5px 8px',
                              background: 'var(--panel)',
                              borderBottom: '1px solid var(--thin)',
                              position: 'sticky',
                              top: 0,
                              zIndex: 1,
                              flexShrink: 0,
                              cursor: 'pointer',
                              fontSize: 12,
                              fontWeight: 600,
                              userSelect: 'none',
                            }}
                            onClick={() => toggleGroupCollapsed(group.status)}
                          >
                            {collapsed ? <ChevronRight size={13} className="dim" style={{ flexShrink: 0 }} /> : <ChevronDown size={13} className="dim" style={{ flexShrink: 0 }} />}
                            {group.status === 'diff' && (
                              <input
                                type="checkbox"
                                style={{ margin: 0, flexShrink: 0 }}
                                checked={allChecked}
                                ref={el => {
                                  if (el) el.indeterminate = someChecked
                                }}
                                onClick={e => e.stopPropagation()}
                                onChange={e => toggleGroupChecked(group.items, e.target.checked)}
                                title="全选/取消全部差异表"
                              />
                            )}
                            <span className={group.tone}>{group.label}</span>
                            <span className="dim mono" style={{ fontSize: 11, marginLeft: 'auto' }}>
                              {group.status === 'diff' ? `${checkedCount}/${group.items.length}` : group.items.length}
                            </span>
                          </div>
                          {!collapsed && group.items.map(t => (
                            <div
                              key={t.key}
                              className={`obj-tree-node ${selectedTableKey === t.key ? 'selected' : ''}`}
                              onClick={() => {
                                setSelectedTableKey(t.key)
                                setSqlFilter('all')
                              }}
                              title={t.skipReason ? `${t.srcTable}：${t.skipReason}` : t.srcTable}
                            >
                              {t.status === 'diff' && (
                                <input
                                  type="checkbox"
                                  style={{ margin: 0, flexShrink: 0 }}
                                  checked={checkedTableKeys.has(t.key)}
                                  onClick={e => e.stopPropagation()}
                                  onChange={e => {
                                    setCheckedTableKeys(prev => {
                                      const next = new Set(prev)
                                      if (e.target.checked) next.add(t.key)
                                      else next.delete(t.key)
                                      return next
                                    })
                                  }}
                                />
                              )}
                              <span className="obj-name mono">
                                {t.dstTable && t.dstTable !== t.srcTable ? `${t.srcTable} → ${t.dstTable}` : t.srcTable}
                              </span>
                              {t.status === 'diff' && (
                                <span className="obj-count" style={{ display: 'inline-flex', gap: 4 }}>
                                  {t.summary.insert > 0 && <span className="green">+{t.summary.insert}</span>}
                                  {t.summary.update > 0 && <span className="amber">~{t.summary.update}</span>}
                                  {t.summary.delete > 0 && <span className="red">-{t.summary.delete}</span>}
                                </span>
                              )}
                              {t.status === 'skipped' && (
                                <span className="obj-count" style={{ maxWidth: 108, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                  {t.skipReason || '跳过'}
                                </span>
                              )}
                              {t.status === 'equal' && <span className="obj-count green">={t.summary.equal}</span>}
                            </div>
                          ))}
                        </div>
                      )
                    })}
                    {!groupedTables.length && <div className="empty-center" style={{ padding: 20 }}>暂无需要显示的表（可勾选“显示一致”）</div>}
                  </div>
                </div>

                <div className="card" style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 10, maxHeight: 500, overflow: 'hidden' }}>
                  {activeTable ? (
                    <>
                      <div className="between" style={{ flexShrink: 0 }}>
                        <div className="stack" style={{ gap: 2 }}>
                          <strong className="mono" style={{ fontSize: 13.5 }}>
                            {activeTable.dstTable && activeTable.dstTable !== activeTable.srcTable
                              ? `${activeTable.srcTable} → ${activeTable.dstTable}`
                              : activeTable.srcTable}
                          </strong>
                          {activeTable.status !== 'skipped' && (
                            <span className="dim" style={{ fontSize: 11.5 }}>
                              主键: {activeTable.pkColumns.join(', ')} · 一致 {activeTable.summary.equal} · 新增 {activeTable.summary.insert} · 更新 {activeTable.summary.update} · 删除 {activeTable.summary.delete}
                            </span>
                          )}
                        </div>
                        {activeTable.status === 'diff' && (
                          <div className="row" style={{ gap: 6 }}>
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => {
                                const text = buildGroupedSql(activeTable.diffs, 'all')
                                navigator.clipboard.writeText(text).catch(() => {})
                                onNotify(`已复制 ${activeTable.srcTable} 的 ${activeTable.diffs.length} 条 SQL`)
                              }}
                            >
                              复制本表 SQL
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={!dstSess || !!dstProfile?.readOnly}
                              onClick={() => executeStatements(activeTable.diffs.map(d => d.sql), `表 ${activeTable.srcTable} 同步`)}
                            >
                              <Play size={12} /> 执行本表 ({activeTable.diffs.length})
                            </button>
                          </div>
                        )}
                      </div>

                      {activeTable.truncated && (
                        <div style={{ flexShrink: 0 }}>
                          <Notice tone="amber">该表行数达到单表上限 {dcResult.summary.maxRows.toLocaleString()} 行，可能存在未比对的后续数据。</Notice>
                        </div>
                      )}

                      {activeTable.status === 'skipped' ? (
                        <Notice tone="amber">已跳过该表：{activeTable.skipReason || '不满足比对条件'}</Notice>
                      ) : activeTable.status === 'equal' ? (
                        <Notice tone="green">两表已比对的 {activeTable.summary.equal} 行数据完全一致。</Notice>
                      ) : (
                        <>
                          <div className="row" style={{ gap: 6, flexShrink: 0 }}>
                            {([
                              ['all', `全部 (${activeTable.diffs.length})`, ''],
                              ['insert', `新增 (${activeTable.summary.insert})`, 'green'],
                              ['update', `更新 (${activeTable.summary.update})`, 'amber'],
                              ['delete', `删除 (${activeTable.summary.delete})`, 'red'],
                            ] as const).map(([key, label, tone]) => (
                              <button
                                key={key}
                                type="button"
                                className={`result-tab ${sqlFilter === key ? 'active' : ''} ${tone}`}
                                onClick={() => setSqlFilter(key)}
                              >
                                {label}
                              </button>
                            ))}
                          </div>
                          <pre className="inspector-ddl" style={{ flex: '1 1 auto', minHeight: 0, maxHeight: 'none' }}>
                            {buildGroupedSql(activeTable.diffs, sqlFilter) || '-- 当前筛选下无 SQL'}
                          </pre>
                        </>
                      )}
                    </>
                  ) : (
                    <div className="empty-center">选择左侧表查看差异详情与同步 SQL</div>
                  )}
                </div>
              </div>

              {dcExecLogs && (
                <div className="card stack" style={{ gap: 4 }}>
                  <strong style={{ fontSize: 12.5 }}>执行日志（{dcExecLogs.length} 条）</strong>
                  {dcExecLogs.map((l, i) => (
                    <div key={i} className="inspector-kv" style={{ borderBottom: '1px solid var(--thin)' }}>
                      <span className="mono">{l.sql.slice(0, 96)}</span>
                      <span className={l.ok ? 'green' : 'red'}>{l.skipped ? '已跳过' : l.ok ? `✓ ${l.durationMs}ms` : `✕ ${l.error}`}</span>
                    </div>
                  ))}
                </div>
              )}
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
