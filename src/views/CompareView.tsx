import React, { useMemo, useState } from 'react'
import { ArrowRight, ChevronDown, ChevronRight, GitCompare, Loader2, Play, Sparkles } from 'lucide-react'
import { computeLineDiff } from '../core/sqlTools.ts'
import { bridge, type LiveSessionInfo, type StoredConnection } from '../platform/bridge.ts'
import { Notice, Tag } from '../components/UiPrimitives.tsx'

interface CompareViewProps {
  connections: StoredConnection[]
  sessions: Record<string, LiveSessionInfo>
  onNotify: (msg: string) => void
}

export function CompareView({ connections, sessions, onNotify }: CompareViewProps) {
  const openProfiles = connections.filter(c => !!sessions[c.id])
  const [srcId, setSrcId] = useState(openProfiles[0]?.id || '')
  const [dstId, setDstId] = useState(openProfiles[1]?.id || openProfiles[0]?.id || '')
  const [srcNs, setSrcNs] = useState('')
  const [dstNs, setDstNs] = useState('')
  const [ignoreCase, setIgnoreCase] = useState(true)
  const [ignoreComments, setIgnoreComments] = useState(false)
  const [showEqual, setShowEqual] = useState(false)
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<any | null>(null)
  const [selectedKey, setSelectedKey] = useState<string>('')
  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(new Set())
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set())
  const [syncOut, setSyncOut] = useState<{ statements: string[]; script: string; warnings: string[] } | null>(null)
  const [execLogs, setExecLogs] = useState<any[] | null>(null)
  const [err, setErr] = useState('')

  const srcSess = sessions[srcId]
  const dstSess = sessions[dstId]

  async function runCompare() {
    if (!srcSess || !dstSess) {
      setErr('请先在左侧连接树打开源和目标数据库会话')
      return
    }
    setErr('')
    setSyncOut(null)
    setExecLogs(null)
    setRunning(true)
    try {
      const sNs = srcNs || (srcSess.levels.hasCatalog ? srcSess.activeDatabase : srcSess.activeSchema)
      const dNs = dstNs || (dstSess.levels.hasCatalog ? dstSess.activeDatabase : dstSess.activeSchema)
      const res = await bridge.compareSchemas({
        srcSessionId: srcSess.sessionId,
        srcCatalog: srcSess.kind === 'mysql' ? sNs : srcSess.activeDatabase,
        srcSchema: srcSess.kind === 'mysql' ? undefined : sNs,
        dstSessionId: dstSess.sessionId,
        dstCatalog: dstSess.kind === 'mysql' ? dNs : dstSess.activeDatabase,
        dstSchema: dstSess.kind === 'mysql' ? undefined : dNs,
        ignoreCase,
        ignoreComments,
      })
      setResult(res)
      const diffKeys = new Set<string>(res.items.filter((i: any) => i.status !== 'equal').map((i: any) => i.key))
      setCheckedKeys(diffKeys)
      const first = res.items.find((i: any) => i.status !== 'equal') || res.items[0]
      setSelectedKey(first?.key || '')
    } catch (e: any) {
      setErr(e?.message || String(e))
    } finally {
      setRunning(false)
    }
  }

  async function generateSync() {
    if (!result || !dstSess || !srcSess) return
    const dNs = dstNs || (dstSess.levels.hasCatalog ? dstSess.activeDatabase : dstSess.activeSchema)
    const out = await bridge.buildSyncScript({
      items: result.items,
      selectedKeys: [...checkedKeys],
      dstKind: dstSess.kind,
      dstSchema: dNs,
      crossDialect: srcSess.kind !== dstSess.kind,
      dstInfo: dstSess.info,
      srcInfo: srcSess.info,
    })
    setSyncOut(out)
    setExecLogs(null)
  }

  async function executeSync() {
    if (!syncOut || !dstSess) return
    const res = await bridge.executeSync(dstSess.sessionId, syncOut.statements)
    setExecLogs(res.logs)
    onNotify(`同步执行完成：成功 ${res.logs.length - res.failed}，失败 ${res.failed}`)
  }

  const visibleItems = useMemo(() => {
    if (!result) return []
    return result.items.filter((i: any) => showEqual || i.status !== 'equal')
  }, [result, showEqual])

  const groupedItems = useMemo(() => {
    const groups: Array<{
      status: 'added' | 'modified' | 'removed' | 'equal'
      label: string
      tone: 'green' | 'amber' | 'red' | 'gray'
      tag: string
      items: any[]
    }> = [
      { status: 'added', label: '新增', tone: 'green', tag: '增', items: [] },
      { status: 'modified', label: '修改', tone: 'amber', tag: '改', items: [] },
      { status: 'removed', label: '删除', tone: 'red', tag: '删', items: [] },
      { status: 'equal', label: '一致', tone: 'gray', tag: '同', items: [] },
    ]
    const byStatus = new Map(groups.map(g => [g.status, g]))
    for (const it of visibleItems) {
      byStatus.get(it.status)?.items.push(it)
    }
    return groups.filter(g => g.items.length > 0)
  }, [visibleItems])

  function toggleGroupChecked(items: any[], checked: boolean) {
    setCheckedKeys(prev => {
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

  const activeItem = result?.items.find((i: any) => i.key === selectedKey) || null
  const diffLines = useMemo(
    () => (activeItem ? computeLineDiff(activeItem.dstDdl || '', activeItem.srcDdl || '') : []),
    [activeItem?.key, activeItem?.srcDdl, activeItem?.dstDdl],
  )

  return (
    <div className="work-scroll stack" style={{ padding: 16, gap: 14 }}>
      <div className="page-head">
        <div>
          <h2 className="page-title"><GitCompare size={20} style={{ verticalAlign: '-3px', marginRight: 6 }} />结构比较与同步</h2>
          <div className="page-hint">支持同库种或跨库种（MySQL ↔ 达梦 DM8 ↔ 人大金仓）比较表、视图、索引、外键与程序对象，生成按依赖排序的同步脚本。</div>
        </div>
      </div>

      <div className="card stack" style={{ gap: 10 }}>
        <div className="row" style={{ gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <label className="field" style={{ flex: 1, minWidth: 200 }}>
            <span className="field-label">源连接（基准）</span>
            <select className="select-control" value={srcId} onChange={e => setSrcId(e.target.value)}>
              <option value="">选择已连接会话…</option>
              {openProfiles.map(p => <option key={p.id} value={p.id}>{p.name} ({p.kind})</option>)}
            </select>
          </label>
          <label className="field" style={{ width: 150 }}>
            <span className="field-label">源库 / 模式</span>
            <input className="input-control mono" value={srcNs} onChange={e => setSrcNs(e.target.value)} placeholder={srcSess?.activeDatabase || srcSess?.activeSchema || '默认'} />
          </label>
          <ArrowRight size={18} className="dim" style={{ marginBottom: 8 }} />
          <label className="field" style={{ flex: 1, minWidth: 200 }}>
            <span className="field-label">目标连接（将被同步）</span>
            <select className="select-control" value={dstId} onChange={e => setDstId(e.target.value)}>
              <option value="">选择已连接会话…</option>
              {openProfiles.map(p => <option key={p.id} value={p.id}>{p.name} ({p.kind})</option>)}
            </select>
          </label>
          <label className="field" style={{ width: 150 }}>
            <span className="field-label">目标库 / 模式</span>
            <input className="input-control mono" value={dstNs} onChange={e => setDstNs(e.target.value)} placeholder={dstSess?.activeDatabase || dstSess?.activeSchema || '默认'} />
          </label>
          <button type="button" className="btn btn-primary" disabled={running} onClick={runCompare}>
            {running ? <Loader2 size={14} className="spin" /> : <GitCompare size={14} />}
            开始比较
          </button>
        </div>
        <div className="row" style={{ gap: 18 }}>
          <label className="checkbox-label"><input type="checkbox" checked={ignoreCase} onChange={e => setIgnoreCase(e.target.checked)} />忽略对象/列名大小写（跨库推荐）</label>
          <label className="checkbox-label"><input type="checkbox" checked={ignoreComments} onChange={e => setIgnoreComments(e.target.checked)} />忽略注释差异</label>
          <label className="checkbox-label"><input type="checkbox" checked={showEqual} onChange={e => setShowEqual(e.target.checked)} />显示无差异对象</label>
        </div>
      </div>

      {err && <Notice tone="red">{err}</Notice>}

      {result && (
        <>
          <div className="grid-4">
            <div className="stat-box"><div className="stat-label">新增对象</div><div className="stat-val green">{result.summary.added}</div></div>
            <div className="stat-box"><div className="stat-label">变更对象</div><div className="stat-val amber">{result.summary.modified}</div></div>
            <div className="stat-box"><div className="stat-label">目标多余</div><div className="stat-val red">{result.summary.removed}</div></div>
            <div className="stat-box"><div className="stat-label">完全一致</div><div className="stat-val">{result.summary.equal}</div></div>
          </div>

          <div className="row" style={{ gap: 12, alignItems: 'stretch', minHeight: 360 }}>
            <div className="card" style={{ width: 320, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 480, overflow: 'hidden' }}>
              <div className="between" style={{ flexShrink: 0 }}>
                <strong style={{ fontSize: 12.5 }}>差异对象 ({visibleItems.length})</strong>
                <button type="button" className="btn btn-sm btn-primary" disabled={!checkedKeys.size} onClick={generateSync}>
                  <Sparkles size={12} /> 生成同步脚本 ({checkedKeys.size})
                </button>
              </div>
              <div style={{ flex: '1 1 auto', minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8 }}>
                {groupedItems.map(group => {
                  const collapsed = collapsedGroups.has(group.status)
                  const checkedCount = group.items.reduce((n, it) => n + (checkedKeys.has(it.key) ? 1 : 0), 0)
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
                        {group.status !== 'equal' && (
                          <input
                            type="checkbox"
                            style={{ margin: 0, flexShrink: 0 }}
                            checked={allChecked}
                            ref={el => {
                              if (el) el.indeterminate = someChecked
                            }}
                            onClick={e => e.stopPropagation()}
                            onChange={e => toggleGroupChecked(group.items, e.target.checked)}
                            title={`全选/取消全部${group.label}对象`}
                          />
                        )}
                        <span className={group.tone}>{group.label}</span>
                        <span className="dim mono" style={{ fontSize: 11, marginLeft: 'auto' }}>
                          {group.status !== 'equal' ? `${checkedCount}/${group.items.length}` : group.items.length}
                        </span>
                      </div>
                      {!collapsed && group.items.map((it: any) => (
                        <div
                          key={it.key}
                          className={`obj-tree-node ${selectedKey === it.key ? 'selected' : ''}`}
                          onClick={() => setSelectedKey(it.key)}
                        >
                          {it.status !== 'equal' && (
                            <input
                              type="checkbox"
                              style={{ margin: 0, flexShrink: 0 }}
                              checked={checkedKeys.has(it.key)}
                              onClick={e => e.stopPropagation()}
                              onChange={e => {
                                setCheckedKeys(prev => {
                                  const next = new Set(prev)
                                  if (e.target.checked) next.add(it.key)
                                  else next.delete(it.key)
                                  return next
                                })
                              }}
                            />
                          )}
                          <Tag tone={group.tone}>{group.tag}</Tag>
                          <span className="obj-name mono" title={it.name}>{it.name}</span>
                          <span className="obj-count">{it.type}</span>
                        </div>
                      ))}
                    </div>
                  )
                })}
              </div>
            </div>

            <div className="card stack" style={{ flex: 1, gap: 10, maxHeight: 480, overflow: 'auto' }}>
              {activeItem ? (
                <>
                  <div className="between">
                    <strong className="mono">{activeItem.type}: {activeItem.name}</strong>
                    <span className="dim" style={{ fontSize: 11.5 }}>红 = 目标现状 · 绿 = 源（目标方言）</span>
                  </div>
                  {activeItem.warnings?.length > 0 && (
                    <Notice tone="amber">{activeItem.warnings.join('；')}</Notice>
                  )}
                  {activeItem.details?.length > 0 && (
                    <div className="table-wrap">
                      <table>
                        <thead><tr><th>类别</th><th>对象</th><th>变化说明</th></tr></thead>
                        <tbody>
                          {activeItem.details.map((d: any, i: number) => (
                            <tr key={i}>
                              <td><Tag tone={d.status === 'added' ? 'green' : d.status === 'removed' ? 'red' : 'amber'}>{d.section}</Tag></td>
                              <td className="mono">{d.name}</td>
                              <td>{d.summary}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  <div className="diff-view" style={{ flex: 1 }}>
                    {diffLines.map((ln, idx) => (
                      <div key={idx} className={`diff-line ${ln.kind === 'add' ? 'add' : ln.kind === 'del' ? 'del' : ''}`}>
                        <span className="diff-ln">{ln.leftNo ?? ''}</span>
                        <span className="diff-ln">{ln.rightNo ?? ''}</span>
                        <span>{ln.kind === 'add' ? '+ ' : ln.kind === 'del' ? '- ' : '  '}{ln.text}</span>
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <div className="empty-center">选择左侧对象查看 DDL 差异</div>
              )}
            </div>
          </div>
        </>
      )}

      {syncOut && (
        <div className="card stack" style={{ gap: 10 }}>
          <div className="between">
            <strong>依赖排序同步脚本（{syncOut.statements.length} 条）</strong>
            <div className="row" style={{ gap: 6 }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={async () => {
                  const fp = await bridge.saveFileDialog({ title: '保存同步脚本', defaultPath: 'sync.sql', filters: [{ name: 'SQL', extensions: ['sql'] }] })
                  if (fp) {
                    await bridge.writeText(fp, syncOut.script)
                    onNotify(`脚本已保存到 ${fp}`)
                  }
                }}
              >
                保存 .sql
              </button>
              <button type="button" className="btn btn-sm btn-danger" disabled={!dstSess || dstSess.kind !== result.summary.dstLabel.split(':')[0]} onClick={executeSync}>
                <Play size={12} /> 在目标库执行
              </button>
            </div>
          </div>
          {syncOut.warnings.length > 0 && <Notice tone="amber">{syncOut.warnings.join('；')}</Notice>}
          <pre className="inspector-ddl" style={{ maxHeight: 280 }}>{syncOut.script || '-- 无需要执行的语句'}</pre>
          {execLogs && (
            <div className="stack" style={{ gap: 4 }}>
              {execLogs.map((l, i) => (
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
  )
}
