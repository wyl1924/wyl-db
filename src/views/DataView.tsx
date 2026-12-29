import React, { useEffect, useState } from 'react'
import { Check, ChevronLeft, ChevronRight, Download, Plus, RefreshCw, RotateCcw, Trash2, Upload } from 'lucide-react'
import { dbKindShort } from '../core/sqlTools.ts'
import type { ResultColumn, TableMeta } from '../core/types.ts'
import { bridge, type LiveSessionInfo, type StoredConnection } from '../platform/bridge.ts'
import { DataGrid, type CellValue, type SelectedCell } from '../components/DataGrid.tsx'
import { Notice, Tag } from '../components/UiPrimitives.tsx'

interface DataViewProps {
  profile: StoredConnection
  session: LiveSessionInfo | null
  schema?: string
  table: string
  pageSize: number
  onNotify: (msg: string) => void
}

export function DataView({ profile, session, schema, table, pageSize, onNotify }: DataViewProps) {
  const [meta, setMeta] = useState<TableMeta | null>(null)
  const [columns, setColumns] = useState<ResultColumn[]>([])
  const [rows, setRows] = useState<CellValue[][]>([])
  const [totalRows, setTotalRows] = useState<number | null>(null)
  const [page, setPage] = useState(0)
  const [whereInput, setWhereInput] = useState('')
  const [orderInput, setOrderInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState('')

  // Staged edits (D07)
  const [dirtyCells, setDirtyCells] = useState<Record<string, CellValue>>({})
  const [deletedRows, setDeletedRows] = useState<Set<number>>(new Set())
  const [newRowCount, setNewRowCount] = useState(0)
  const [selectedCell, setSelectedCell] = useState<SelectedCell | null>(null)
  const [previewSql, setPreviewSql] = useState<string[] | null>(null)
  const [cellPreview, setCellPreview] = useState<{ col: string; value: CellValue } | null>(null)

  // CSV Import modal (D12)
  const [importOpen, setImportOpen] = useState(false)
  const [csvPath, setCsvPath] = useState('')
  const [csvPreview, setCsvPreview] = useState<{ headers: string[]; rows: string[][]; totalLines: number } | null>(null)
  const [csvMapping, setCsvMapping] = useState<Array<{ csvIndex: number; column: string }>>([])

  const pkCols = meta?.primaryKey?.columns || []
  const canEdit = !!session && !profile.readOnly && pkCols.length > 0

  async function load(nextPage = page) {
    if (!session) return
    setLoading(true)
    setErr('')
    try {
      const [m, res] = await Promise.all([
        meta ? Promise.resolve(meta) : bridge.readTable(session.sessionId, { catalog: schema, schema, name: table }),
        bridge.browseData({
          sessionId: session.sessionId,
          schema,
          table,
          offset: nextPage * pageSize,
          limit: pageSize,
          where: whereInput,
          orderBy: orderInput,
        }),
      ])
      setMeta(m)
      setColumns(res.columns)
      setRows(res.rows)
      setTotalRows(res.totalRows)
      setDirtyCells({})
      setDeletedRows(new Set())
      setNewRowCount(0)
      setSelectedCell(null)
    } catch (e: any) {
      setErr(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    setPage(0)
    load(0)
  }, [session?.sessionId, schema, table])

  function stageEdit(rowIdx: number, colIdx: number, value: CellValue) {
    setDirtyCells(prev => ({ ...prev, [`${rowIdx}:${colIdx}`]: value }))
  }

  const baseLen = rows.length - newRowCount
  const selectedRow = selectedCell && selectedCell.r < rows.length ? selectedCell.r : null
  const isSelectedNewRow = selectedRow !== null && selectedRow >= baseLen
  const isSelectedDeleted = selectedRow !== null && deletedRows.has(selectedRow)

  function addNewRow() {
    if (!canEdit) return
    const nextIdx = rows.length
    setRows(prev => [...prev, columns.map(() => null)])
    setNewRowCount(c => c + 1)
    setSelectedCell({ r: nextIdx, c: 0 })
  }

  function toggleDeleteSelectedRow() {
    if (!canEdit || selectedRow === null) return
    if (selectedRow >= baseLen) {
      const delIdx = selectedRow
      setRows(prev => prev.filter((_, i) => i !== delIdx))
      setNewRowCount(c => Math.max(0, c - 1))
      setDirtyCells(prev => {
        const next: Record<string, CellValue> = {}
        for (const [key, val] of Object.entries(prev)) {
          const [rs, cs] = key.split(':').map(Number)
          if (rs === delIdx) continue
          next[rs > delIdx ? `${rs - 1}:${cs}` : key] = val
        }
        return next
      })
      setSelectedCell(null)
      return
    }
    setDeletedRows(prev => {
      const next = new Set(prev)
      if (next.has(selectedRow)) next.delete(selectedRow)
      else next.add(selectedRow)
      return next
    })
  }

  function buildPayload() {
    const pkIndices = pkCols.map(p => columns.findIndex(c => c.name.toLowerCase() === p.toLowerCase()))
    const pkOf = (r: CellValue[]) => Object.fromEntries(pkCols.map((p, i) => [p, r[pkIndices[i]]]))

    const deletes: Array<Record<string, CellValue>> = []
    for (const rIdx of deletedRows) {
      if (rIdx < baseLen) deletes.push(pkOf(rows[rIdx]))
    }

    const updatesMap = new Map<number, Record<string, CellValue>>()
    const insertsMap = new Map<number, Record<string, CellValue>>()
    for (const [key, val] of Object.entries(dirtyCells)) {
      const [rs, cs] = key.split(':').map(Number)
      if (deletedRows.has(rs)) continue
      const colName = columns[cs]?.name
      if (!colName) continue
      if (rs >= baseLen) {
        const obj = insertsMap.get(rs) || {}
        obj[colName] = val
        insertsMap.set(rs, obj)
      } else {
        const obj = updatesMap.get(rs) || {}
        obj[colName] = val
        updatesMap.set(rs, obj)
      }
    }

    const updates = [...updatesMap.entries()].map(([rIdx, changes]) => ({
      pk: pkOf(rows[rIdx]),
      changes,
    }))
    const inserts = [...insertsMap.values()]
    return { sessionId: session!.sessionId, schema, table, pkColumns: pkCols, inserts, updates, deletes }
  }

  const activeDirtyCount = Object.keys(dirtyCells).filter(key => !deletedRows.has(Number(key.split(':')[0]))).length
  const pendingCount = activeDirtyCount + deletedRows.size + newRowCount

  async function openPreview() {
    if (!session) return
    try {
      const stmts = await bridge.previewEdits(buildPayload())
      if (!stmts.length) {
        onNotify('没有需要提交的变更')
        return
      }
      setPreviewSql(stmts)
    } catch (e: any) {
      setErr(e?.message || String(e))
    }
  }

  async function applyChanges() {
    if (!session) return
    try {
      const res = await bridge.applyEdits(buildPayload())
      setPreviewSql(null)
      onNotify(`已应用 ${res.applied} 条数据修改`)
      load(page)
    } catch (e: any) {
      setErr(e?.message || String(e))
    }
  }

  async function handleExportCsv() {
    if (!session) return
    const filePath = await bridge.saveFileDialog({
      title: `导出表 ${table} 为 CSV`,
      defaultPath: `${table}.csv`,
      filters: [{ name: 'CSV', extensions: ['csv'] }],
    })
    if (!filePath) return
    const res = await bridge.exportTableCsv({ sessionId: session.sessionId, schema, tableName: table, filePath })
    onNotify(`已导出 ${res.rowCount} 行到 ${filePath}`)
  }

  async function pickCsvImport() {
    const fp = await bridge.openFileDialog({ title: '选择要导入的 CSV 文件', filters: [{ name: 'CSV', extensions: ['csv', 'txt'] }] })
    if (!fp) return
    const prev = await bridge.previewCsv(fp)
    setCsvPath(fp)
    setCsvPreview(prev)
    const tableCols = meta?.columns.map(c => c.name) || columns.map(c => c.name)
    setCsvMapping(
      prev.headers
        .map((h, i) => ({ csvIndex: i, column: tableCols.find(c => c.toLowerCase() === h.toLowerCase()) || '' }))
        .filter(x => x.column),
    )
    setImportOpen(true)
  }

  async function runCsvImport() {
    if (!session || !csvPath || !csvMapping.length) return
    const res = await bridge.importCsv({ sessionId: session.sessionId, schema, tableName: table, filePath: csvPath, hasHeader: true, mapping: csvMapping, emptyAsNull: true })
    setImportOpen(false)
    onNotify(`CSV 导入完成：成功 ${res.inserted} 行，失败 ${res.failed} 行`)
    load(0)
  }

  return (
    <div className="sql-workspace">
      <div className="term-toolbar" style={{ flexWrap: 'wrap', gap: 6 }}>
        <div className="row" style={{ gap: 8 }}>
          <span className={`db-badge ${profile.kind}`}>{dbKindShort(profile.kind)}</span>
          <strong>{schema ? `${schema}.${table}` : table}</strong>
          {totalRows !== null && <Tag tone="gray">共 {totalRows.toLocaleString()} 行</Tag>}
          {!pkCols.length && meta && <Tag tone="amber">无主键（只读）</Tag>}
          {profile.readOnly && <Tag tone="gray">连接只读</Tag>}
        </div>
        <div className="row" style={{ gap: 6 }}>
          <input className="input-control mono" style={{ height: 26, width: 170, fontSize: 12 }} placeholder="WHERE 条件" value={whereInput} onChange={e => setWhereInput(e.target.value)} onKeyDown={e => e.key === 'Enter' && load(0)} />
          <input className="input-control mono" style={{ height: 26, width: 140, fontSize: 12 }} placeholder="ORDER BY" value={orderInput} onChange={e => setOrderInput(e.target.value)} onKeyDown={e => e.key === 'Enter' && load(0)} />
          <button type="button" className="btn btn-sm" onClick={() => { setPage(0); load(0) }} disabled={loading}>
            <RefreshCw size={12} /> 刷新
          </button>
          <span className="term-divider" />
          <button type="button" className="btn btn-sm" disabled={!canEdit} onClick={addNewRow}><Plus size={12} /> 新增</button>
          <button
            type="button"
            className={`btn btn-sm ${isSelectedDeleted ? '' : 'btn-danger'}`}
            disabled={!canEdit || selectedRow === null}
            onClick={toggleDeleteSelectedRow}
            title={
              selectedRow === null
                ? '请先选中要删除的行'
                : isSelectedNewRow
                  ? `移除第 ${selectedRow + 1} 行（尚未提交的新增行）`
                  : isSelectedDeleted
                    ? `取消第 ${selectedRow + 1} 行的删除标记`
                    : `标记第 ${selectedRow + 1} 行删除（点击「预览并提交」后生效）`
            }
          >
            <Trash2 size={12} /> {isSelectedNewRow ? '删除新行' : isSelectedDeleted ? '取消删除' : '标记删除'}
          </button>
          {pendingCount > 0 && (
            <>
              <button type="button" className="btn btn-sm btn-primary" onClick={openPreview}>
                <Check size={12} /> 预览并提交 ({pendingCount})
              </button>
              <button type="button" className="btn btn-sm" onClick={() => load(page)}>
                <RotateCcw size={12} /> 撤销
              </button>
            </>
          )}
          <span className="term-divider" />
          <button type="button" className="btn btn-sm" onClick={handleExportCsv}><Download size={12} /> 导出</button>
          <button type="button" className="btn btn-sm" disabled={!session || profile.readOnly} onClick={pickCsvImport}><Upload size={12} /> 导入</button>
        </div>
      </div>

      {err && <div style={{ padding: '8px 12px' }}><Notice tone="red">{err}</Notice></div>}
      {!pkCols.length && meta && (
        <div style={{ padding: '6px 12px' }}>
          <Notice tone="amber">该表未定义主键，在线编辑已禁用（防止误改多行）。可通过 SQL 编辑器执行精确的 UPDATE / DELETE。</Notice>
        </div>
      )}

      <DataGrid
        columns={columns}
        rows={rows}
        kind={profile.kind}
        tableName={table}
        editable={canEdit}
        dirtyCells={dirtyCells}
        deletedRows={deletedRows}
        newRowCount={newRowCount}
        selectedCell={selectedCell}
        onSelectCell={setSelectedCell}
        onCellEdit={stageEdit}
        onInspectCell={(col, value) => setCellPreview({ col, value })}
        onNotify={onNotify}
      />

      <div className="term-footer-tools" style={{ justifyContent: 'space-between' }}>
        <div className="row" style={{ gap: 8 }}>
          <button type="button" className="btn btn-sm" disabled={page <= 0 || loading} onClick={() => { setPage(page - 1); load(page - 1) }}>
            <ChevronLeft size={12} /> 上一页
          </button>
          <span className="dim mono" style={{ fontSize: 12 }}>
            第 {page + 1} 页{totalRows !== null ? ` / 共 ${Math.max(1, Math.ceil(totalRows / pageSize))} 页` : ''}（每页 {pageSize} 行）
          </span>
          <button type="button" className="btn btn-sm" disabled={rows.length < pageSize || loading} onClick={() => { setPage(page + 1); load(page + 1) }}>
            下一页 <ChevronRight size={12} />
          </button>
        </div>
        <span className="dim" style={{ fontSize: 11.5 }}>{pkCols.length ? `主键: ${pkCols.join(', ')}` : '只读浏览'}</span>
      </div>

      {previewSql && (
        <div className="modal-backdrop" onClick={() => setPreviewSql(null)}>
          <div className="modal-panel" style={{ width: 640 }} onClick={e => e.stopPropagation()}>
            <div className="modal-header"><strong>预览待提交的数据变更 SQL（{previewSql.length} 条）</strong></div>
            <div className="modal-body">
              <pre className="inspector-ddl" style={{ maxHeight: 340 }}>{previewSql.map(s => `${s};`).join('\n')}</pre>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setPreviewSql(null)}>返回修改</button>
              <button type="button" className="btn btn-primary" onClick={applyChanges}>确认执行</button>
            </div>
          </div>
        </div>
      )}

      {importOpen && csvPreview && (
        <div className="modal-backdrop" onClick={() => setImportOpen(false)}>
          <div className="modal-panel" style={{ width: 680 }} onClick={e => e.stopPropagation()}>
            <div className="modal-header"><strong>CSV 导入向导 · {table}</strong></div>
            <div className="modal-body stack" style={{ gap: 10 }}>
              <div className="dim" style={{ fontSize: 12 }}>源文件：{csvPath}（共 {csvPreview.totalLines} 行数据）</div>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>CSV 列</th><th>示例值</th><th>目标表列</th></tr></thead>
                  <tbody>
                    {csvPreview.headers.map((h, i) => {
                      const cur = csvMapping.find(m => m.csvIndex === i)?.column || ''
                      const tableCols = meta?.columns.map(c => c.name) || columns.map(c => c.name)
                      return (
                        <tr key={i}>
                          <td className="mono">{h}</td>
                          <td className="dim mono">{csvPreview.rows[0]?.[i] ?? ''}</td>
                          <td>
                            <select
                              className="select-control"
                              style={{ height: 26, fontSize: 12 }}
                              value={cur}
                              onChange={e => {
                                const col = e.target.value
                                setCsvMapping(prev => {
                                  const filtered = prev.filter(x => x.csvIndex !== i)
                                  return col ? [...filtered, { csvIndex: i, column: col }] : filtered
                                })
                              }}
                            >
                              <option value="">（忽略）</option>
                              {tableCols.map(c => <option key={c} value={c}>{c}</option>)}
                            </select>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setImportOpen(false)}>取消</button>
              <button type="button" className="btn btn-primary" disabled={!csvMapping.length} onClick={runCsvImport}>开始导入</button>
            </div>
          </div>
        </div>
      )}

      {cellPreview && (
        <div className="modal-backdrop" onClick={() => setCellPreview(null)}>
          <div className="modal-panel" style={{ width: 600 }} onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <strong>大字段 / 单元格预览 · {cellPreview.col}</strong>
              <button type="button" className="btn btn-sm" onClick={() => setCellPreview(null)}>关闭</button>
            </div>
            <div className="modal-body">
              <pre className="inspector-ddl" style={{ maxHeight: 380, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                {cellPreview.value === null ? 'NULL' : String(cellPreview.value)}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
