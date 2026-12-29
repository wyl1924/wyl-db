import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Bookmark,
  Check,
  Download,
  History,
  Lock,
  Play,
  RotateCcw,
  Sparkles,
  Square,
  Wand2,
} from 'lucide-react'
import type { ConnectionGroup, DbKind, QueryResult } from '../core/types.ts'
import { dbKindShort, formatSql, SQL_KEYWORDS, tokenizeSqlLine, wordBeforeCaret } from '../core/sqlTools.ts'
import { bridge, type LiveSessionInfo, type ScriptResultItem, type SqlSnippet, type StoredConnection } from '../platform/bridge.ts'
import { DataGrid } from '../components/DataGrid.tsx'
import { Dot, Notice, Tag } from '../components/UiPrimitives.tsx'

interface QueryViewProps {
  tabId: string
  profile: StoredConnection
  group?: ConnectionGroup
  session: LiveSessionInfo | null
  initialSql: string
  snippets: SqlSnippet[]
  maxQueryRows: number
  editorFontSize: number
  onSqlChange: (sql: string) => void
  onSessionUpdate: (info: LiveSessionInfo) => void
  onTxChange: (inTx: boolean) => void
  onReconnect: () => void
  onOpenHistory: () => void
  onSaveSnippet: (title: string, sql: string, kind: DbKind | 'all') => void
  onNotify: (msg: string) => void
}

export function QueryView({
  profile,
  group,
  session,
  initialSql,
  snippets,
  maxQueryRows,
  editorFontSize,
  onSqlChange,
  onSessionUpdate,
  onTxChange,
  onReconnect,
  onOpenHistory,
  onSaveSnippet,
  onNotify,
}: QueryViewProps) {
  const [sql, setSql] = useState(initialSql)
  const [running, setRunning] = useState(false)
  const [results, setResults] = useState<ScriptResultItem[]>([])
  const [explainRes, setExplainRes] = useState<QueryResult | null>(null)
  const [activeResIdx, setActiveResIdx] = useState<number | 'messages' | 'explain'>(0)
  const [catalogs, setCatalogs] = useState<string[]>([])
  const [schemas, setSchemas] = useState<string[]>([])
  const [acData, setAcData] = useState<{ tables: string[]; views: string[]; columnsByTable: Record<string, string[]> }>({
    tables: [],
    views: [],
    columnsByTable: {},
  })
  const [acOpen, setAcOpen] = useState(false)
  const [acIndex, setAcIndex] = useState(0)
  const [acWord, setAcWord] = useState('')
  const [pendingConfirm, setPendingConfirm] = useState<{ reasons: string[]; sql: string; mode: 'all' | 'current' | 'selected'; script: string } | null>(null)
  const [showSnippets, setShowSnippets] = useState(false)
  const [snippetTitle, setSnippetTitle] = useState('')
  const [editorHeightPct, setEditorHeightPct] = useState(44)
  const [cellPreview, setCellPreview] = useState<{ col: string; value: any } | null>(null)

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const highlightRef = useRef<HTMLPreElement>(null)
  const autoSelectedRef = useRef<string | null>(null)
  const pendingContextRef = useRef<Promise<LiveSessionInfo | null> | null>(null)

  async function applyContext(ctx: { database?: string; schema?: string }, failPrefix: string): Promise<LiveSessionInfo | null> {
    if (!session) return null
    const task = bridge
      .useContext(session.sessionId, ctx)
      .then(updated => {
        onSessionUpdate(updated)
        return updated
      })
      .catch((err: any) => {
        onNotify(`${failPrefix}：${err?.message || String(err)}`)
        return null
      })
    pendingContextRef.current = task
    try {
      return await task
    } finally {
      if (pendingContextRef.current === task) pendingContextRef.current = null
    }
  }

  useEffect(() => {
    setSql(initialSql)
  }, [initialSql])

  useEffect(() => {
    if (!session) return
    let cancelled = false
    ;(async () => {
      if (session.levels.hasCatalog) {
        const cats = await bridge.listCatalogs(session.sessionId).catch(() => [])
        if (cancelled) return
        setCatalogs(cats)
        if (session.kind === 'mysql' && !session.activeDatabase && cats.length > 0 && autoSelectedRef.current !== session.sessionId) {
          autoSelectedRef.current = session.sessionId
          const updated = await applyContext({ database: cats[0] }, `自动切换数据库 ${cats[0]} 失败`)
          if (updated) return
        }
      }
      if (session.levels.hasSchema) {
        const schs = await bridge.listSchemas(session.sessionId, session.activeDatabase).catch(() => [])
        if (!cancelled) setSchemas(schs)
      }
      if (session.kind === 'mysql' && !session.activeDatabase) {
        if (!cancelled) setAcData({ tables: [], views: [], columnsByTable: {} })
        return
      }
      const ac = await bridge
        .autocompleteSchema(session.sessionId, { catalog: session.activeDatabase, schema: session.activeSchema })
        .catch(() => ({ tables: [], views: [], columnsByTable: {} }))
      if (!cancelled) setAcData(ac)
    })()
    return () => {
      cancelled = true
    }
  }, [session?.sessionId, session?.activeDatabase, session?.activeSchema])

  const lines = useMemo(() => sql.split('\n'), [sql])

  const acSuggestions = useMemo(() => {
    const q = acWord.toLowerCase()
    if (!q || q.length < 1) return []
    const items: Array<{ label: string; kind: string }> = []
    if (q.includes('.')) {
      const [prefix, colQ] = q.split('.')
      const matchedTable = Object.keys(acData.columnsByTable).find(t => t.toLowerCase() === prefix)
      if (matchedTable) {
        for (const c of acData.columnsByTable[matchedTable]) {
          if (!colQ || c.toLowerCase().startsWith(colQ)) items.push({ label: c, kind: `列 · ${matchedTable}` })
        }
        return items.slice(0, 20)
      }
    }
    for (const t of acData.tables) if (t.toLowerCase().includes(q)) items.push({ label: t, kind: '表' })
    for (const v of acData.views) if (v.toLowerCase().includes(q)) items.push({ label: v, kind: '视图' })
    for (const kw of SQL_KEYWORDS) if (kw.toLowerCase().startsWith(q)) items.push({ label: kw, kind: '关键字' })
    return items.slice(0, 18)
  }, [acWord, acData])

  function updateSql(val: string) {
    setSql(val)
    onSqlChange(val)
  }

  function cursorLine(): number {
    const el = textareaRef.current
    if (!el) return 1
    return el.value.slice(0, el.selectionStart).split('\n').length
  }

  async function execute(mode: 'all' | 'current' | 'selected', confirmed = false, overrideScript?: string) {
    if (!session) {
      onReconnect()
      return
    }
    const el = textareaRef.current
    const selectedText = el && el.selectionStart !== el.selectionEnd ? el.value.slice(el.selectionStart, el.selectionEnd) : ''
    const script = overrideScript ?? (mode === 'selected' ? selectedText : sql)
    if (!script.trim()) return

    setRunning(true)
    setExplainRes(null)
    try {
      if (pendingContextRef.current) await pendingContextRef.current
      const res = await bridge.runScript({
        sessionId: session.sessionId,
        script,
        mode: mode === 'current' ? 'current' : 'all',
        cursorLine: cursorLine(),
        maxRows: maxQueryRows,
        confirmDangerous: confirmed,
      })
      if (res.blocked) {
        if (res.requireConfirm) {
          setPendingConfirm({ reasons: res.reasons || ['危险语句'], sql: res.sql || script, mode, script })
        } else {
          setResults([{ columns: [], rows: [], affected: null, truncated: false, durationMs: 0, sql: res.sql || script, startLine: 1, error: res.reason }])
          setActiveResIdx('messages')
        }
        return
      }
      setResults(res.results)
      if (typeof res.inTransaction === 'boolean') {
        onTxChange(res.inTransaction)
        onSessionUpdate({ ...session, inTransaction: res.inTransaction })
      }
      const firstRowIdx = res.results.findIndex(r => r.columns.length > 0)
      const hasErr = res.results.some(r => !!r.error)
      if (hasErr) setActiveResIdx('messages')
      else if (firstRowIdx >= 0) setActiveResIdx(firstRowIdx)
      else setActiveResIdx('messages')
    } catch (err: any) {
      setResults([{ columns: [], rows: [], affected: null, truncated: false, durationMs: 0, sql: script, startLine: 1, error: err?.message || String(err) }])
      setActiveResIdx('messages')
    } finally {
      setRunning(false)
    }
  }

  async function handleExplain() {
    if (!session) return
    const el = textareaRef.current
    const target = (el && el.selectionStart !== el.selectionEnd ? el.value.slice(el.selectionStart, el.selectionEnd) : sql).trim()
    if (!target) return
    try {
      if (pendingContextRef.current) await pendingContextRef.current
      const r = await bridge.explain(session.sessionId, target)
      setExplainRes(r)
      setActiveResIdx('explain')
    } catch (err: any) {
      onNotify(`执行计划失败：${err?.message || String(err)}`)
    }
  }

  async function handleExportResult(format: 'csv' | 'json' | 'sql' | 'excel') {
    const idx = typeof activeResIdx === 'number' ? activeResIdx : 0
    const r = results[idx]
    if (!r || !r.columns.length) return
    const ext = format === 'excel' ? 'xls' : format
    const filePath = await bridge.saveFileDialog({
      title: `导出查询结果为 ${format.toUpperCase()}`,
      defaultPath: `query-result.${ext}`,
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
    })
    if (!filePath) return
    await bridge.exportRows({
      filePath,
      format,
      columns: r.columns.map(c => c.name),
      rows: r.rows,
      kind: profile.kind,
      tableName: 'query_result',
    })
    onNotify(`已导出 ${r.rows.length} 行到 ${filePath}`)
  }

  function applySuggestion(label: string) {
    const el = textareaRef.current
    if (!el) return
    const pos = el.selectionStart
    const word = wordBeforeCaret(sql, pos)
    const dotPos = word.lastIndexOf('.')
    const replaceStart = dotPos >= 0 ? pos - (word.length - dotPos - 1) : pos - word.length
    const next = sql.slice(0, replaceStart) + label + sql.slice(pos)
    updateSql(next)
    setAcOpen(false)
    requestAnimationFrame(() => {
      el.focus()
      const caret = replaceStart + label.length
      el.setSelectionRange(caret, caret)
    })
  }

  function startResize(e: React.MouseEvent) {
    const startY = e.clientY
    const startPct = editorHeightPct
    const host = (e.currentTarget.parentElement as HTMLElement)?.getBoundingClientRect()
    if (!host) return
    const onMove = (ev: MouseEvent) => {
      const next = startPct + ((ev.clientY - startY) / host.height) * 100
      setEditorHeightPct(Math.max(18, Math.min(78, next)))
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const isProd = group?.envKind === 'prod'
  const activeRes = typeof activeResIdx === 'number' ? results[activeResIdx] : null

  return (
    <div className="sql-workspace" style={{ ['--sql-font' as any]: `${editorFontSize}px` }}>
      {/* Context toolbar matching wyl-ops term-toolbar */}
      <div className="term-toolbar" style={{ flexWrap: 'wrap', gap: 6 }}>
        <div className="term-toolbar-group" style={{ gap: 8 }}>
          {isProd && <Tag tone="amber">生产环境</Tag>}
          {profile.readOnly && <Tag tone="gray"><Lock size={11} style={{ verticalAlign: '-1px', marginRight: 2 }} />只读</Tag>}
          <span className={`db-badge ${profile.kind}`}>{dbKindShort(profile.kind)}</span>
          <strong style={{ fontSize: 12.5 }}>{profile.name}</strong>
          <Dot tone={session ? 'green' : 'red'} />
          {!session && (
            <button type="button" className="btn btn-sm btn-primary" onClick={onReconnect}>重连</button>
          )}
          {session && session.levels.hasCatalog && catalogs.length > 0 && (() => {
            const hasActiveCatalog = catalogs.includes(session.activeDatabase)
            return (
              <select
                className="select-control"
                style={{ height: 26, padding: '0 6px', fontSize: 12, width: 'auto', minWidth: 110 }}
                value={hasActiveCatalog ? session.activeDatabase : ''}
                onChange={e => {
                  if (e.target.value) void applyContext({ database: e.target.value }, '切换数据库失败')
                }}
              >
                {!hasActiveCatalog && <option value="" disabled>未选择数据库</option>}
                {catalogs.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            )
          })()}
          {session && session.levels.hasSchema && schemas.length > 0 && (() => {
            const hasActiveSchema = schemas.includes(session.activeSchema)
            return (
              <select
                className="select-control"
                style={{ height: 26, padding: '0 6px', fontSize: 12, width: 'auto', minWidth: 110 }}
                value={hasActiveSchema ? session.activeSchema : ''}
                onChange={e => {
                  if (e.target.value) void applyContext({ schema: e.target.value }, '切换模式失败')
                }}
              >
                {!hasActiveSchema && <option value="" disabled>未选择模式</option>}
                {schemas.map(s => <option key={s} value={s}>{s}</option>)}
              </select>
            )
          })()}
        </div>

        <div className="term-actions" style={{ gap: 6 }}>
          <button type="button" className="btn btn-sm btn-primary" disabled={running} onClick={() => execute('all')} title="运行全部 (⌘/Ctrl+Enter)">
            <Play size={12} /> 运行
          </button>
          <button type="button" className="btn btn-sm" disabled={running} onClick={() => execute('current')} title="运行光标所在语句">
            当前语句
          </button>
          <button type="button" className="btn btn-sm" disabled={running} onClick={() => execute('selected')}>
            选中
          </button>
          {running && (
            <button type="button" className="btn btn-sm btn-danger" onClick={() => session && bridge.cancelQuery(session.sessionId)}>
              <Square size={12} /> 停止
            </button>
          )}
          <button type="button" className="btn btn-sm" onClick={handleExplain} disabled={!session}>
            <Sparkles size={12} /> 计划
          </button>
          <button type="button" className="btn btn-sm" onClick={() => updateSql(formatSql(sql))}>
            <Wand2 size={12} /> 格式化
          </button>
          <span className="term-divider" />
          <label className="checkbox-label" style={{ fontSize: 11.5 }}>
            <input
              type="checkbox"
              checked={session?.autoCommit ?? true}
              disabled={!session}
              onChange={async e => {
                if (!session) return
                const updated = await bridge.setAutoCommit(session.sessionId, e.target.checked)
                onSessionUpdate(updated)
                onTxChange(updated.inTransaction)
              }}
            />
            自动提交
          </label>
          {session && !session.autoCommit && (
            <>
              <button
                type="button"
                className="btn btn-sm"
                onClick={async () => {
                  const u = await bridge.commit(session.sessionId)
                  onSessionUpdate(u)
                  onTxChange(u.inTransaction)
                  onNotify('事务已提交')
                }}
              >
                <Check size={12} /> 提交
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={async () => {
                  const u = await bridge.rollback(session.sessionId)
                  onSessionUpdate(u)
                  onTxChange(u.inTransaction)
                  onNotify('事务已回滚')
                }}
              >
                <RotateCcw size={12} /> 回滚
              </button>
            </>
          )}
        </div>
      </div>

      {/* Editor pane */}
      <div className="sql-split-editor" style={{ flex: `0 0 ${editorHeightPct}%` }}>
        <div className="sql-editor-surface">
          <div className="sql-editor-inner">
            <div className="sql-gutter">
              {lines.map((_, i) => <div key={i}>{i + 1}</div>)}
            </div>
            <div className="sql-code-stack">
              <pre className="sql-highlight" ref={highlightRef} aria-hidden="true">
                {lines.map((ln, idx) => (
                  <div key={idx}>
                    {tokenizeSqlLine(ln).map((tok, ti) =>
                      tok.type === 'plain' ? (
                        <React.Fragment key={ti}>{tok.text}</React.Fragment>
                      ) : (
                        <span key={ti} className={`sql-tok-${tok.type}`}>{tok.text}</span>
                      ),
                    )}
                    {ln === '' ? ' ' : ''}
                  </div>
                ))}
              </pre>
              <textarea
                ref={textareaRef}
                className="sql-textarea"
                spellCheck={false}
                value={sql}
                placeholder="-- 在此输入 SQL，⌘/Ctrl+Enter 运行，Ctrl+Space 补全"
                onChange={e => {
                  updateSql(e.target.value)
                  const w = wordBeforeCaret(e.target.value, e.target.selectionStart)
                  setAcWord(w)
                  setAcOpen(w.length >= 2)
                  setAcIndex(0)
                }}
                onKeyDown={e => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault()
                    const el = e.currentTarget
                    execute(el.selectionStart !== el.selectionEnd ? 'selected' : 'all')
                    return
                  }
                  if (e.ctrlKey && e.key === ' ') {
                    e.preventDefault()
                    const el = e.currentTarget
                    setAcWord(wordBeforeCaret(el.value, el.selectionStart) || 's')
                    setAcOpen(true)
                    return
                  }
                  if (acOpen && acSuggestions.length) {
                    if (e.key === 'ArrowDown') {
                      e.preventDefault()
                      setAcIndex(i => (i + 1) % acSuggestions.length)
                    } else if (e.key === 'ArrowUp') {
                      e.preventDefault()
                      setAcIndex(i => (i - 1 + acSuggestions.length) % acSuggestions.length)
                    } else if (e.key === 'Tab' || e.key === 'Enter') {
                      e.preventDefault()
                      applySuggestion(acSuggestions[acIndex].label)
                    } else if (e.key === 'Escape') {
                      setAcOpen(false)
                    }
                  } else if (e.key === 'Tab') {
                    e.preventDefault()
                    const el = e.currentTarget
                    const s = el.selectionStart
                    const end = el.selectionEnd
                    const next = sql.slice(0, s) + '  ' + sql.slice(end)
                    updateSql(next)
                    requestAnimationFrame(() => el.setSelectionRange(s + 2, s + 2))
                  }
                }}
                onBlur={() => setTimeout(() => setAcOpen(false), 120)}
              />
            </div>
          </div>
          {acOpen && acSuggestions.length > 0 && (
            <div className="sql-autocomplete" style={{ left: 60, top: 34 }}>
              {acSuggestions.map((it, idx) => (
                <div
                  key={`${it.kind}-${it.label}-${idx}`}
                  className={`sql-ac-item ${idx === acIndex ? 'active' : ''}`}
                  onMouseDown={ev => {
                    ev.preventDefault()
                    applySuggestion(it.label)
                  }}
                >
                  <span>{it.label}</span>
                  <span className="sql-ac-kind">{it.kind}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="split-pane-resizer" onMouseDown={startResize} />

      {/* Result pane */}
      <div className="sql-result-pane">
        <div className="result-tab-bar" style={{ justifyContent: 'space-between' }}>
          <div className="row" style={{ gap: 4 }}>
            {results.map((r, i) => (
              <button
                key={i}
                type="button"
                className={`result-tab ${activeResIdx === i ? 'active' : ''} ${r.error ? 'err' : ''}`}
                onClick={() => setActiveResIdx(i)}
              >
                {r.error ? `错误 ${i + 1}` : r.columns.length ? `结果 ${i + 1} (${r.rows.length}${r.truncated ? '+' : ''})` : `消息 ${i + 1}`}
              </button>
            ))}
            <button type="button" className={`result-tab ${activeResIdx === 'messages' ? 'active' : ''}`} onClick={() => setActiveResIdx('messages')}>
              执行日志 ({results.length})
            </button>
            {explainRes && (
              <button type="button" className={`result-tab ${activeResIdx === 'explain' ? 'active' : ''}`} onClick={() => setActiveResIdx('explain')}>
                执行计划
              </button>
            )}
          </div>
          {activeRes && activeRes.columns.length > 0 && (
            <div className="row" style={{ gap: 4 }}>
              <span className="dim" style={{ fontSize: 11 }}>{activeRes.durationMs} ms</span>
              <button type="button" className="btn btn-sm" onClick={() => handleExportResult('csv')}><Download size={12} /> CSV</button>
              <button type="button" className="btn btn-sm" onClick={() => handleExportResult('excel')}>Excel</button>
              <button type="button" className="btn btn-sm" onClick={() => handleExportResult('json')}>JSON</button>
              <button type="button" className="btn btn-sm" onClick={() => handleExportResult('sql')}>SQL</button>
            </div>
          )}
        </div>

        {activeResIdx === 'explain' && explainRes ? (
          <DataGrid columns={explainRes.columns} rows={explainRes.rows} kind={profile.kind} onNotify={onNotify} />
        ) : activeResIdx === 'messages' ? (
          <div style={{ padding: 12, overflow: 'auto', flex: 1 }} className="stack">
            {results.length === 0 && <div className="dim">尚未执行语句。</div>}
            {results.map((r, i) => (
              <div key={i} className="card" style={{ padding: 10, borderColor: r.error ? 'rgba(255,133,137,0.4)' : undefined }}>
                <div className="between" style={{ marginBottom: 4 }}>
                  <span className={r.error ? 'red' : 'green'} style={{ fontSize: 12, fontWeight: 600 }}>
                    {r.error ? `✕ 第 ${r.startLine} 行附近执行失败` : `✓ 第 ${r.startLine} 行执行成功`}
                  </span>
                  <span className="dim mono" style={{ fontSize: 11 }}>
                    {r.durationMs} ms{r.affected !== null ? ` · 影响 ${r.affected} 行` : r.columns.length ? ` · 返回 ${r.rows.length} 行` : ''}
                  </span>
                </div>
                <pre className="inspector-ddl" style={{ maxHeight: 80 }}>{r.sql}</pre>
                {r.error && <div className="red mono" style={{ fontSize: 12, marginTop: 6 }}>{r.error}</div>}
              </div>
            ))}
          </div>
        ) : activeRes ? (
          activeRes.columns.length ? (
            <DataGrid
              columns={activeRes.columns}
              rows={activeRes.rows}
              kind={profile.kind}
              onInspectCell={(col, value) => setCellPreview({ col, value })}
              onNotify={onNotify}
            />
          ) : (
            <div className="empty-center">
              <div className="green">执行成功 · 影响 {activeRes.affected ?? 0} 行 · {activeRes.durationMs} ms</div>
            </div>
          )
        ) : (
          <div className="empty-center">
            <div>输入 SQL 后点击「运行」或按 ⌘/Ctrl + Enter</div>
            <div className="dim" style={{ fontSize: 12 }}>支持按方言拆分 MySQL DELIMITER、达梦/金仓 PL/SQL 块（BEGIN…END;）及 $$ 字符串</div>
          </div>
        )}
      </div>

      {/* Bottom tool strip matching wyl-ops term-footer-tools */}
      <div className="term-footer-tools" style={{ justifyContent: 'space-between' }}>
        <div className="row" style={{ gap: 8 }}>
          <button type="button" className="term-action-link" onClick={() => setShowSnippets(v => !v)}>
            <Bookmark size={12} /> 片段 ({snippets.length})
          </button>
          <button type="button" className="term-action-link" onClick={onOpenHistory}>
            <History size={12} /> 历史
          </button>
          <button type="button" className="term-action-link" onClick={() => updateSql(formatSql(sql))}>
            <Wand2 size={12} /> 格式化
          </button>
        </div>
        {isProd && (
          <span className="wyl-prod-pill">
            <AlertTriangle size={11} /> 当前连接为生产库
          </span>
        )}
      </div>

      {showSnippets && (
        <div className="modal-backdrop" onClick={() => setShowSnippets(false)}>
          <div className="modal-panel" style={{ width: 580 }} onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <strong>SQL 片段库</strong>
              <button type="button" className="btn btn-sm" onClick={() => setShowSnippets(false)}>关闭</button>
            </div>
            <div className="modal-body stack" style={{ gap: 10 }}>
              <div className="row" style={{ gap: 8 }}>
                <input className="input-control" style={{ flex: 1 }} placeholder="输入标题保存当前编辑器 SQL 为片段…" value={snippetTitle} onChange={e => setSnippetTitle(e.target.value)} />
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => {
                    if (!snippetTitle.trim() || !sql.trim()) return
                    onSaveSnippet(snippetTitle.trim(), sql, profile.kind)
                    setSnippetTitle('')
                    onNotify('片段已保存')
                  }}
                >
                  保存当前 SQL
                </button>
              </div>
              {snippets.map(sn => (
                <div key={sn.id} className="card" style={{ padding: 10 }}>
                  <div className="between" style={{ marginBottom: 4 }}>
                    <div className="row" style={{ gap: 6 }}>
                      <strong>{sn.title}</strong>
                      <Tag tone={sn.kind === 'all' ? 'gray' : sn.kind === 'mysql' ? 'blue' : sn.kind === 'dm' ? 'amber' : sn.kind === 'xugu' ? 'green' : 'purple'}>{sn.kind}</Tag>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        updateSql(sql ? `${sql}\n\n${sn.sql}` : sn.sql)
                        setShowSnippets(false)
                      }}
                    >
                      插入
                    </button>
                  </div>
                  <pre className="inspector-ddl" style={{ maxHeight: 80 }}>{sn.sql}</pre>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {pendingConfirm && (
        <div className="modal-backdrop" onClick={() => setPendingConfirm(null)}>
          <div className="modal-panel" style={{ width: 540 }} onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <strong className="amber">⚠ 危险 SQL 执行确认</strong>
            </div>
            <div className="modal-body stack" style={{ gap: 10 }}>
              <Notice tone="amber">
                目标：<strong>{profile.name}</strong>（{session?.activeDatabase || session?.activeSchema || profile.host}）{isProd ? ' · 生产环境' : ''}
              </Notice>
              <ul style={{ margin: 0, paddingLeft: 20, fontSize: 13 }}>
                {pendingConfirm.reasons.map((r, i) => <li key={i}>{r}</li>)}
              </ul>
              <pre className="inspector-ddl" style={{ maxHeight: 160 }}>{pendingConfirm.sql}</pre>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setPendingConfirm(null)}>取消</button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => {
                  const p = pendingConfirm
                  setPendingConfirm(null)
                  execute(p.mode, true, p.script)
                }}
              >
                我已核对目标库，确认执行
              </button>
            </div>
          </div>
        </div>
      )}

      {cellPreview && (
        <div className="modal-backdrop" onClick={() => setCellPreview(null)}>
          <div className="modal-panel" style={{ width: 600 }} onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <strong>单元格详情 · {cellPreview.col}</strong>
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
