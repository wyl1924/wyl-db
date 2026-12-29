import React, { useMemo, useRef, useState } from 'react'
import { Copy, Maximize2 } from 'lucide-react'
import type { DbKind, ResultColumn } from '../core/types.ts'
import { formatResultCopy } from '../core/sqlTools.ts'

export type CellValue = string | number | boolean | null

export interface SelectedCell {
  r: number
  c: number | null
}

const ROW_HEIGHT = 28
const OVERSCAN = 12

interface DataGridProps {
  columns: ResultColumn[]
  rows: CellValue[][]
  kind: DbKind
  tableName?: string
  editable?: boolean
  /** Map of `${rowIdx}:${colIdx}` -> edited string/null value */
  dirtyCells?: Record<string, CellValue>
  deletedRows?: Set<number>
  newRowCount?: number
  selectedCell?: SelectedCell | null
  onSelectCell?: (cell: SelectedCell | null) => void
  onCellEdit?: (rowIdx: number, colIdx: number, value: CellValue) => void
  onInspectCell?: (colName: string, value: CellValue) => void
  onNotify?: (msg: string) => void
}

/**
 * High-performance virtualized data grid: smoothly scrolls 100k+ rows via viewport slicing,
 * supports inline editing, NULL styling, dirty highlights, and clipboard export.
 */
export function DataGrid({
  columns,
  rows,
  kind,
  tableName = 'table_name',
  editable = false,
  dirtyCells,
  deletedRows,
  newRowCount = 0,
  selectedCell,
  onSelectCell,
  onCellEdit,
  onInspectCell,
  onNotify,
}: DataGridProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportH, setViewportH] = useState(420)
  const [innerSelected, setInnerSelected] = useState<SelectedCell | null>(null)
  const [editing, setEditing] = useState<{ r: number; c: number } | null>(null)
  const [draft, setDraft] = useState('')
  const [sortCol, setSortCol] = useState<{ idx: number; dir: 'asc' | 'desc' } | null>(null)

  const rawSelected = selectedCell !== undefined ? selectedCell : innerSelected
  const selected = rawSelected && rawSelected.r < rows.length ? rawSelected : null

  function selectCell(next: SelectedCell | null) {
    if (selectedCell === undefined) setInnerSelected(next)
    onSelectCell?.(next)
  }

  const displayRows = useMemo(() => {
    const indexed = rows.map((row, origIdx) => ({ row, origIdx }))
    if (!sortCol || editable) return indexed
    const { idx, dir } = sortCol
    const sign = dir === 'asc' ? 1 : -1
    return [...indexed].sort((a, b) => {
      const av = a.row[idx]
      const bv = b.row[idx]
      if (av === null && bv === null) return 0
      if (av === null) return -1 * sign
      if (bv === null) return 1 * sign
      const an = Number(av)
      const bn = Number(bv)
      if (Number.isFinite(an) && Number.isFinite(bn) && String(av) !== '' && String(bv) !== '') {
        return (an - bn) * sign
      }
      return String(av).localeCompare(String(bv)) * sign
    })
  }, [rows, sortCol, editable])

  const total = displayRows.length
  const startIdx = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN)
  const visibleCount = Math.ceil(viewportH / ROW_HEIGHT) + OVERSCAN * 2
  const endIdx = Math.min(total, startIdx + visibleCount)
  const topPad = startIdx * ROW_HEIGHT
  const bottomPad = Math.max(0, (total - endIdx) * ROW_HEIGHT)

  function handleScroll(e: React.UIEvent<HTMLDivElement>) {
    const el = e.currentTarget
    setScrollTop(el.scrollTop)
    if (el.clientHeight !== viewportH) setViewportH(el.clientHeight)
  }

  function startEdit(origRow: number, colIdx: number, curVal: CellValue) {
    if (!editable || deletedRows?.has(origRow)) return
    setEditing({ r: origRow, c: colIdx })
    setDraft(curVal === null ? '' : String(curVal))
  }

  function commitEdit(origRow: number, colIdx: number, asNull = false) {
    onCellEdit?.(origRow, colIdx, asNull ? null : draft)
    setEditing(null)
  }

  async function copyAs(mode: 'csv' | 'tsv' | 'insert' | 'markdown') {
    const colNames = columns.map(c => c.name)
    const slice = rows.slice(0, 5000)
    const text = formatResultCopy(mode, colNames, slice, kind, tableName)
    await navigator.clipboard.writeText(text).catch(() => {})
    onNotify?.(`已复制 ${slice.length} 行（${mode.toUpperCase()}）`)
  }

  if (!columns.length) {
    return <div className="empty-center">无返回列</div>
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div className="vgrid-scroll" ref={scrollRef} onScroll={handleScroll}>
        <table className="vgrid-table">
          <thead>
            <tr>
              <th className="rownum">#</th>
              {columns.map((c, idx) => (
                <th
                  key={`${c.name}-${idx}`}
                  onClick={() => {
                    if (editable) return
                    setSortCol(prev =>
                      prev && prev.idx === idx
                        ? prev.dir === 'asc'
                          ? { idx, dir: 'desc' }
                          : null
                        : { idx, dir: 'asc' },
                    )
                  }}
                  style={{ cursor: editable ? 'default' : 'pointer' }}
                  title={c.type ? `${c.name} (${c.type})` : c.name}
                >
                  {c.name}
                  {sortCol?.idx === idx ? (sortCol.dir === 'asc' ? ' ▲' : ' ▼') : ''}
                  {c.type && <span className="col-type">{c.type}</span>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {topPad > 0 && (
              <tr>
                <td colSpan={columns.length + 1} style={{ height: topPad, padding: 0, border: 0 }} />
              </tr>
            )}
            {displayRows.slice(startIdx, endIdx).map(({ row, origIdx }, localOffset) => {
              const visualNum = startIdx + localOffset + 1
              const isNew = newRowCount > 0 && origIdx >= rows.length - newRowCount
              const isDel = !!deletedRows?.has(origIdx)
              const isRowSel = selected?.r === origIdx
              const rowCls = [isDel ? 'row-deleted' : isNew ? 'row-new' : '', isRowSel ? 'row-selected' : '']
                .filter(Boolean)
                .join(' ')
              return (
                <tr key={origIdx} className={rowCls}>
                  <td
                    className="rownum"
                    onClick={() => selectCell({ r: origIdx, c: null })}
                    title={`点击选中第 ${visualNum} 行`}
                  >
                    {visualNum}
                  </td>
                  {columns.map((col, colIdx) => {
                    const key = `${origIdx}:${colIdx}`
                    const isDirty = !!dirtyCells && key in dirtyCells
                    const val = isDirty ? dirtyCells[key] : row[colIdx] ?? null
                    const isSel = isRowSel && selected?.c === colIdx
                    const isEd = editing?.r === origIdx && editing?.c === colIdx
                    return (
                      <td
                        key={colIdx}
                        className={`${val === null ? 'cell-null' : ''} ${isDirty ? 'cell-dirty' : ''} ${isSel ? 'cell-selected' : ''}`}
                        onClick={() => selectCell({ r: origIdx, c: colIdx })}
                        onDoubleClick={() => startEdit(origIdx, colIdx, val)}
                        title={val === null ? 'NULL' : String(val)}
                      >
                        {isEd ? (
                          <input
                            className="vgrid-edit-input"
                            autoFocus
                            value={draft}
                            onChange={e => setDraft(e.target.value)}
                            onBlur={() => commitEdit(origIdx, colIdx, false)}
                            onKeyDown={e => {
                              if (e.key === 'Enter') commitEdit(origIdx, colIdx, false)
                              else if (e.key === 'Escape') setEditing(null)
                              else if (e.key === 'n' && (e.metaKey || e.ctrlKey)) {
                                e.preventDefault()
                                commitEdit(origIdx, colIdx, true)
                              }
                            }}
                          />
                        ) : val === null ? (
                          'NULL'
                        ) : (
                          String(val)
                        )}
                      </td>
                    )
                  })}
                </tr>
              )
            })}
            {bottomPad > 0 && (
              <tr>
                <td colSpan={columns.length + 1} style={{ height: bottomPad, padding: 0, border: 0 }} />
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="result-tab-bar" style={{ justifyContent: 'space-between', borderTop: '1px solid var(--thin)', borderBottom: 0 }}>
        <div className="row" style={{ gap: 6 }}>
          <span className="dim" style={{ fontSize: 11.5 }}>
            {rows.length.toLocaleString()} 行 × {columns.length} 列
            {selected && (
              selected.c !== null && columns[selected.c]
                ? ` · 已选 (${selected.r + 1}, ${columns[selected.c].name})`
                : ` · 已选第 ${selected.r + 1} 行`
            )}
            {editable && ' · 双击编辑，⌘/Ctrl+N 设为 NULL'}
          </span>
        </div>
        <div className="row" style={{ gap: 4 }}>
          {selected && selected.c !== null && onInspectCell && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                const colIdx = selected.c!
                const key = `${selected.r}:${colIdx}`
                const val = dirtyCells && key in dirtyCells ? dirtyCells[key] : rows[selected.r]?.[colIdx] ?? null
                onInspectCell(columns[colIdx]?.name || '', val)
              }}
            >
              <Maximize2 size={12} /> 查看单元格
            </button>
          )}
          <button type="button" className="btn btn-sm" onClick={() => copyAs('tsv')}><Copy size={12} /> TSV</button>
          <button type="button" className="btn btn-sm" onClick={() => copyAs('csv')}>CSV</button>
          <button type="button" className="btn btn-sm" onClick={() => copyAs('insert')}>INSERT</button>
          <button type="button" className="btn btn-sm" onClick={() => copyAs('markdown')}>MD</button>
        </div>
      </div>
    </div>
  )
}
