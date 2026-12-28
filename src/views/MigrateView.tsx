import React, { useEffect, useState } from 'react'
import { ArrowRight, Download, Loader2, Play, RotateCcw, Square } from 'lucide-react'
import { bridge, type LiveSessionInfo, type StoredConnection } from '../platform/bridge.ts'
import { Notice, ProgressBar, StepBar, Tag } from '../components/UiPrimitives.tsx'

interface MigrateViewProps {
  connections: StoredConnection[]
  sessions: Record<string, LiveSessionInfo>
  onNotify: (msg: string) => void
}

const STEPS = ['选择源与目标', '选择迁移表', '类型映射与 DDL', '执行迁移', '校验报告']

export function MigrateView({ connections, sessions, onNotify }: MigrateViewProps) {
  const openProfiles = connections.filter(c => !!sessions[c.id])
  const [step, setStep] = useState(0)
  const [srcId, setSrcId] = useState(openProfiles[0]?.id || '')
  const [dstId, setDstId] = useState(openProfiles[1]?.id || openProfiles[0]?.id || '')
  const [srcNs, setSrcNs] = useState('')
  const [dstNs, setDstNs] = useState('')
  const [srcTables, setSrcTables] = useState<string[]>([])
  const [selectedTables, setSelectedTables] = useState<Set<string>>(new Set())
  const [plan, setPlan] = useState<any[]>([])
  const [overrides, setOverrides] = useState<Record<string, Record<string, string>>>({})
  const [batchSize, setBatchSize] = useState(500)
  const [dropExisting, setDropExisting] = useState(false)
  const [addForeignKeys, setAddForeignKeys] = useState(true)
  const [validateChecksum, setValidateChecksum] = useState(true)
  const [jobId, setJobId] = useState(`mig-${Date.now()}`)
  const [running, setRunning] = useState(false)
  const [progressMsg, setProgressMsg] = useState('')
  const [progressPct, setProgressPct] = useState<number | null>(null)
  const [result, setResult] = useState<{ report: any; markdown: string; html: string } | null>(null)
  const [err, setErr] = useState('')

  const srcSess = sessions[srcId]
  const dstSess = sessions[dstId]

  useEffect(() => {
    return bridge.onEvent(evt => {
      if (evt?.type === 'migrate-progress' && evt.jobId === jobId) {
        setProgressMsg(evt.message || evt.phase)
        if (evt.totalRows > 0 && evt.migratedRows >= 0) {
          setProgressPct(Math.round((evt.migratedRows / evt.totalRows) * 100))
        }
      }
    })
  }, [jobId])

  async function loadTables() {
    if (!srcSess || !dstSess) {
      setErr('请先在左侧连接树打开源和目标数据库会话')
      return
    }
    setErr('')
    const ns = srcNs || (srcSess.levels.hasCatalog ? srcSess.activeDatabase : srcSess.activeSchema)
    const objs = await bridge.listObjects(srcSess.sessionId, {
      catalog: srcSess.kind === 'mysql' ? ns : srcSess.activeDatabase,
      schema: srcSess.kind === 'mysql' ? undefined : ns,
      type: 'table',
    })
    const names = objs.map(o => o.name)
    setSrcTables(names)
    setSelectedTables(new Set(names))
    setStep(1)
  }

  async function buildPlan() {
    if (!srcSess || !dstSess || !selectedTables.size) return
    setErr('')
    try {
      const sNs = srcNs || (srcSess.levels.hasCatalog ? srcSess.activeDatabase : srcSess.activeSchema)
      const dNs = dstNs || (dstSess.levels.hasCatalog ? dstSess.activeDatabase : dstSess.activeSchema)
      const p = await bridge.planMigration({
        srcSessionId: srcSess.sessionId,
        srcCatalog: srcSess.kind === 'mysql' ? sNs : srcSess.activeDatabase,
        srcSchema: srcSess.kind === 'mysql' ? undefined : sNs,
        dstSessionId: dstSess.sessionId,
        dstSchema: dNs,
        tableNames: [...selectedTables],
      })
      setPlan(p)
      setOverrides({})
      setStep(2)
    } catch (e: any) {
      setErr(e?.message || String(e))
    }
  }

  async function startMigration(resume = false) {
    if (!srcSess || !dstSess) return
    setErr('')
    setRunning(true)
    setProgressPct(0)
    const nextJobId = resume ? jobId : `mig-${Date.now()}`
    if (!resume) setJobId(nextJobId)
    setStep(3)
    try {
      const sNs = srcNs || (srcSess.levels.hasCatalog ? srcSess.activeDatabase : srcSess.activeSchema)
      const dNs = dstNs || (dstSess.levels.hasCatalog ? dstSess.activeDatabase : dstSess.activeSchema)
      const res = await bridge.runMigration({
        jobId: nextJobId,
        resume,
        srcSessionId: srcSess.sessionId,
        srcCatalog: srcSess.kind === 'mysql' ? sNs : srcSess.activeDatabase,
        srcSchema: srcSess.kind === 'mysql' ? undefined : sNs,
        dstSessionId: dstSess.sessionId,
        dstCatalog: dstSess.kind === 'mysql' ? dNs : dstSess.activeDatabase,
        dstSchema: dstSess.kind === 'mysql' ? undefined : dNs,
        tables: plan.map(item => ({
          name: item.name,
          table: item.table,
          typeOverrides: overrides[item.name] || {},
          createDdl: true,
          copyData: true,
        })),
        batchSize,
        dropExisting,
        addForeignKeys,
        validateChecksum,
      })
      setResult(res)
      setProgressPct(100)
      setStep(4)
      onNotify(`迁移完成：共迁移 ${res.report.totalMigratedRows} 行，失败 ${res.report.totalFailedRows} 行`)
    } catch (e: any) {
      setErr(e?.message || String(e))
    } finally {
      setRunning(false)
    }
  }

  async function saveReport(fmt: 'md' | 'html') {
    if (!result) return
    const fp = await bridge.saveFileDialog({
      title: `导出迁移报告 (${fmt.toUpperCase()})`,
      defaultPath: `${result.report.jobId}.${fmt}`,
      filters: [{ name: fmt.toUpperCase(), extensions: [fmt] }],
    })
    if (!fp) return
    await bridge.writeText(fp, fmt === 'md' ? result.markdown : result.html)
    onNotify(`报告已保存：${fp}`)
  }

  return (
    <div className="work-scroll stack" style={{ padding: 16, gap: 14 }}>
      <div className="page-head">
        <div>
          <h2 className="page-title">跨库数据迁移向导</h2>
          <div className="page-hint">支持 MySQL ↔ 达梦 DM8 ↔ 人大金仓表结构转换、可编辑类型映射、按主键批量迁移与断点续传、迁移校验与报告导出。</div>
        </div>
      </div>

      <StepBar steps={STEPS} current={step} />
      {err && <Notice tone="red">{err}</Notice>}

      {step === 0 && (
        <div className="card stack" style={{ gap: 12 }}>
          <div className="row" style={{ gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}>
            <label className="field" style={{ flex: 1 }}>
              <span className="field-label">源连接</span>
              <select className="select-control" value={srcId} onChange={e => setSrcId(e.target.value)}>
                <option value="">选择源会话…</option>
                {openProfiles.map(p => <option key={p.id} value={p.id}>{p.name} ({p.kind})</option>)}
              </select>
            </label>
            <label className="field" style={{ width: 170 }}>
              <span className="field-label">源库 / 模式</span>
              <input className="input-control mono" value={srcNs} onChange={e => setSrcNs(e.target.value)} placeholder={srcSess?.activeDatabase || srcSess?.activeSchema || '默认'} />
            </label>
            <ArrowRight size={18} className="dim" style={{ marginBottom: 8 }} />
            <label className="field" style={{ flex: 1 }}>
              <span className="field-label">目标连接</span>
              <select className="select-control" value={dstId} onChange={e => setDstId(e.target.value)}>
                <option value="">选择目标会话…</option>
                {openProfiles.map(p => <option key={p.id} value={p.id}>{p.name} ({p.kind})</option>)}
              </select>
            </label>
            <label className="field" style={{ width: 170 }}>
              <span className="field-label">目标库 / 模式</span>
              <input className="input-control mono" value={dstNs} onChange={e => setDstNs(e.target.value)} placeholder={dstSess?.activeDatabase || dstSess?.activeSchema || '默认'} />
            </label>
          </div>
          <div className="row" style={{ gap: 16, flexWrap: 'wrap' }}>
            <label className="field" style={{ width: 140 }}>
              <span className="field-label">批大小（行）</span>
              <input className="input-control mono" type="number" min={50} max={5000} value={batchSize} onChange={e => setBatchSize(Number(e.target.value) || 500)} />
            </label>
            <label className="checkbox-label"><input type="checkbox" checked={dropExisting} onChange={e => setDropExisting(e.target.checked)} />建表前 DROP 已存在表</label>
            <label className="checkbox-label"><input type="checkbox" checked={addForeignKeys} onChange={e => setAddForeignKeys(e.target.checked)} />数据写入后补建外键</label>
            <label className="checkbox-label"><input type="checkbox" checked={validateChecksum} onChange={e => setValidateChecksum(e.target.checked)} />抽样 SHA-256 校验和</label>
          </div>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn btn-primary" onClick={loadTables}>下一步：读取表清单</button>
          </div>
        </div>
      )}

      {step === 1 && (
        <div className="card stack" style={{ gap: 12 }}>
          <div className="between">
            <strong>选择需要迁移的表（已选 {selectedTables.size} / {srcTables.length}）</strong>
            <div className="row" style={{ gap: 6 }}>
              <button type="button" className="btn btn-sm" onClick={() => setSelectedTables(new Set(srcTables))}>全选</button>
              <button type="button" className="btn btn-sm" onClick={() => setSelectedTables(new Set())}>清空</button>
            </div>
          </div>
          <div className="grid-3">
            {srcTables.map(name => (
              <label key={name} className="checkbox-label mono" style={{ padding: '4px 6px', borderRadius: 4, background: 'var(--surface)' }}>
                <input
                  type="checkbox"
                  checked={selectedTables.has(name)}
                  onChange={e => {
                    setSelectedTables(prev => {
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
          <div className="between">
            <button type="button" className="btn" onClick={() => setStep(0)}>上一步</button>
            <button type="button" className="btn btn-primary" disabled={!selectedTables.size} onClick={buildPlan}>下一步：生成类型映射</button>
          </div>
        </div>
      )}

      {step === 2 && (
        <div className="stack" style={{ gap: 12 }}>
          {plan.map(item => (
            <div key={item.name} className="card stack" style={{ gap: 8 }}>
              <div className="between">
                <div className="row" style={{ gap: 8 }}>
                  <strong className="mono">{item.name}</strong>
                  <Tag tone={item.hasPk ? 'green' : 'amber'}>{item.hasPk ? `PK: ${item.pkColumns.join(', ')}` : '无主键（OFFSET 迁移）'}</Tag>
                </div>
                <span className="dim" style={{ fontSize: 11.5 }}>{item.columnMappings.length} 列</span>
              </div>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>列名</th><th>源类型</th><th>目标类型（可改）</th><th>转换提示</th></tr></thead>
                  <tbody>
                    {item.columnMappings.map((cm: any) => (
                      <tr key={cm.column}>
                        <td className="mono">{cm.column}</td>
                        <td className="mono dim">{cm.srcType}</td>
                        <td>
                          <input
                            className="input-control mono"
                            style={{ height: 26, fontSize: 12 }}
                            value={overrides[item.name]?.[cm.column] ?? cm.dstType}
                            onChange={e =>
                              setOverrides(prev => ({
                                ...prev,
                                [item.name]: { ...(prev[item.name] || {}), [cm.column]: e.target.value },
                              }))
                            }
                          />
                        </td>
                        <td className="amber" style={{ fontSize: 11.5 }}>{cm.warnings.join('；') || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <details>
                <summary className="dim" style={{ cursor: 'pointer', fontSize: 12 }}>查看目标 DDL 预览</summary>
                <pre className="inspector-ddl" style={{ marginTop: 6 }}>{item.previewDdl}</pre>
              </details>
            </div>
          ))}
          <div className="between">
            <button type="button" className="btn" onClick={() => setStep(1)}>上一步</button>
            <button type="button" className="btn btn-primary" onClick={() => startMigration(false)}>
              <Play size={14} /> 开始执行迁移
            </button>
          </div>
        </div>
      )}

      {step === 3 && (
        <div className="card stack" style={{ gap: 12 }}>
          <div className="between">
            <div className="row" style={{ gap: 8 }}>
              {running && <Loader2 size={15} className="spin" />}
              <strong>任务 {jobId}</strong>
            </div>
            <div className="row" style={{ gap: 6 }}>
              {running && (
                <button type="button" className="btn btn-sm btn-danger" onClick={() => bridge.cancelJob(jobId)}>
                  <Square size={12} /> 中止迁移
                </button>
              )}
              {!running && (
                <button type="button" className="btn btn-sm btn-primary" onClick={() => startMigration(true)}>
                  <RotateCcw size={12} /> 从断点续传
                </button>
              )}
            </div>
          </div>
          <ProgressBar value={progressPct} tone="green" />
          <div className="dim mono" style={{ fontSize: 12 }}>{progressMsg || '正在初始化…'}</div>
        </div>
      )}

      {step === 4 && result && (
        <div className="stack" style={{ gap: 12 }}>
          <div className="grid-4">
            <div className="stat-box"><div className="stat-label">迁移表数</div><div className="stat-val">{result.report.tables.length}</div></div>
            <div className="stat-box"><div className="stat-label">已迁移行数</div><div className="stat-val green">{result.report.totalMigratedRows.toLocaleString()}</div></div>
            <div className="stat-box"><div className="stat-label">失败行数</div><div className={`stat-val ${result.report.totalFailedRows ? 'red' : ''}`}>{result.report.totalFailedRows}</div></div>
            <div className="stat-box"><div className="stat-label">外键错误</div><div className={`stat-val ${result.report.fkErrors.length ? 'amber' : ''}`}>{result.report.fkErrors.length}</div></div>
          </div>

          <div className="card stack" style={{ gap: 10 }}>
            <div className="between">
              <strong>逐表校验报告</strong>
              <div className="row" style={{ gap: 6 }}>
                <button type="button" className="btn btn-sm" onClick={() => saveReport('md')}><Download size={12} /> 导出 Markdown</button>
                <button type="button" className="btn btn-sm" onClick={() => saveReport('html')}><Download size={12} /> 导出 HTML</button>
                <button type="button" className="btn btn-sm" onClick={() => setStep(0)}>新建迁移</button>
              </div>
            </div>
            <div className="table-wrap">
              <table>
                <thead><tr><th>表名</th><th>状态</th><th>源行数</th><th>目标行数</th><th>成功</th><th>失败</th><th>校验和</th><th>耗时</th><th>提示</th></tr></thead>
                <tbody>
                  {result.report.tables.map((t: any) => (
                    <tr key={t.table}>
                      <td className="mono">{t.table}</td>
                      <td><Tag tone={t.status === 'ok' ? 'green' : t.status === 'partial' ? 'amber' : 'red'}>{t.status}</Tag></td>
                      <td className="mono">{t.srcRows}</td>
                      <td className="mono">{t.dstRows}</td>
                      <td className="mono">{t.migratedRows}</td>
                      <td className="mono">{t.failedRows}</td>
                      <td>{t.checksumMatch === null ? '—' : t.checksumMatch ? <span className="green">一致</span> : <span className="red">不一致</span>}</td>
                      <td className="mono dim">{t.durationMs}ms</td>
                      <td style={{ fontSize: 11.5 }}>{[...t.errors, ...t.warnings].join('；') || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
