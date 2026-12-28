import React, { useEffect, useState } from 'react'
import { Download, History, RefreshCw, Trash2, Upload } from 'lucide-react'
import { dbKindShort } from '../core/sqlTools.ts'
import { bridge, type AppPreferences, type HistoryEntry, type SqlSnippet } from '../platform/bridge.ts'
import { Notice, Tag } from '../components/UiPrimitives.tsx'

export function HistoryView({
  history,
  snippets,
  onInsertSql,
  onClearHistory,
  onDeleteSnippet,
}: {
  history: HistoryEntry[]
  snippets: SqlSnippet[]
  onInsertSql: (sql: string) => void
  onClearHistory: () => void
  onDeleteSnippet: (id: string) => void
}) {
  const [sub, setSub] = useState<'history' | 'snippets'>('history')
  const [q, setQ] = useState('')
  const filteredHist = history.filter(h => !q.trim() || h.sql.toLowerCase().includes(q.toLowerCase()) || h.profileName.toLowerCase().includes(q.toLowerCase()))

  return (
    <div className="work-scroll stack" style={{ padding: 16, gap: 14 }}>
      <div className="page-head">
        <div>
          <h2 className="page-title"><History size={20} style={{ verticalAlign: '-3px', marginRight: 6 }} />查询历史与 SQL 片段</h2>
          <div className="page-hint">按连接记录最近 500 条 SQL 执行耗时、影响行数与错误信息，支持一键回填编辑器。</div>
        </div>
      </div>

      <div className="between">
        <div className="subtabs">
          <button type="button" className={`subtab-btn ${sub === 'history' ? 'active' : ''}`} onClick={() => setSub('history')}>执行历史 ({history.length})</button>
          <button type="button" className={`subtab-btn ${sub === 'snippets' ? 'active' : ''}`} onClick={() => setSub('snippets')}>SQL 片段 ({snippets.length})</button>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <input className="input-control" style={{ width: 220, height: 30 }} placeholder="检索历史 SQL / 连接…" value={q} onChange={e => setQ(e.target.value)} />
          {sub === 'history' && <button type="button" className="btn btn-sm" onClick={onClearHistory}><Trash2 size={12} /> 清空</button>}
        </div>
      </div>

      {sub === 'history' ? (
        <div className="stack" style={{ gap: 8 }}>
          {!filteredHist.length && <div className="dim">暂无匹配的查询历史。</div>}
          {filteredHist.map(h => (
            <div key={h.id} className="card stack" style={{ padding: 10, gap: 6 }}>
              <div className="between">
                <div className="row" style={{ gap: 6 }}>
                  <Tag tone={h.ok ? 'green' : 'red'}>{h.ok ? '成功' : '失败'}</Tag>
                  <span className={`db-badge ${h.kind}`}>{dbKindShort(h.kind)}</span>
                  <strong style={{ fontSize: 12.5 }}>{h.profileName}</strong>
                  {h.database && <span className="dim mono" style={{ fontSize: 11.5 }}>{h.database}</span>}
                </div>
                <div className="row" style={{ gap: 8 }}>
                  <span className="dim mono" style={{ fontSize: 11 }}>{h.durationMs}ms · {h.rows} 行 · {h.executedAt.replace('T', ' ').slice(0, 19)}</span>
                  <button type="button" className="btn btn-sm" onClick={() => onInsertSql(h.sql)}>填入编辑器</button>
                </div>
              </div>
              <pre className="inspector-ddl" style={{ maxHeight: 72 }}>{h.sql}</pre>
              {h.error && <div className="red mono" style={{ fontSize: 11.5 }}>{h.error}</div>}
            </div>
          ))}
        </div>
      ) : (
        <div className="stack" style={{ gap: 8 }}>
          {snippets.map(sn => (
            <div key={sn.id} className="card stack" style={{ padding: 10, gap: 6 }}>
              <div className="between">
                <div className="row" style={{ gap: 6 }}>
                  <strong>{sn.title}</strong>
                  <Tag tone="gray">{sn.kind}</Tag>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <button type="button" className="btn btn-sm" onClick={() => onInsertSql(sn.sql)}>填入编辑器</button>
                  <button type="button" className="btn btn-sm" onClick={() => onDeleteSnippet(sn.id)}><Trash2 size={12} /></button>
                </div>
              </div>
              <pre className="inspector-ddl" style={{ maxHeight: 110 }}>{sn.sql}</pre>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function SettingsView({
  preferences,
  onSavePreferences,
  onImportExportDone,
  onNotify,
}: {
  preferences: AppPreferences
  onSavePreferences: (patch: Partial<AppPreferences>) => void
  onImportExportDone: () => void
  onNotify: (msg: string) => void
}) {
  const [drivers, setDrivers] = useState<Record<string, { ok: boolean; optional?: boolean; detail: string }> | null>(null)
  const [appInfo, setAppInfo] = useState<any>(null)

  async function probe() {
    const [d, i] = await Promise.all([bridge.probeDrivers(), bridge.appInfo()])
    setDrivers(d)
    setAppInfo(i)
  }

  useEffect(() => {
    probe()
  }, [])

  return (
    <div className="work-scroll stack" style={{ padding: 16, gap: 14, maxWidth: 820 }}>
      <div className="page-head">
        <div>
          <h2 className="page-title">偏好设置与环境自检</h2>
          <div className="page-hint">沿用 WYL Ops 极简墨绿配色与高对比度主题，支持连接配置脱敏导入导出及驱动健康诊断。</div>
        </div>
      </div>

      <div className="card stack" style={{ gap: 12 }}>
        <div className="card-title">外观与编辑器</div>
        <div className="grid-2">
          <label className="field">
            <span className="field-label">主题模式</span>
            <select className="select-control" value={preferences.theme} onChange={e => onSavePreferences({ theme: e.target.value as 'dark' | 'light' })}>
              <option value="dark">深色（极简墨绿）</option>
              <option value="light">浅色</option>
            </select>
          </label>
          <label className="field">
            <span className="field-label">SQL 编辑器字号</span>
            <input className="input-control mono" type="number" min={11} max={20} value={preferences.editorFontSize} onChange={e => onSavePreferences({ editorFontSize: Number(e.target.value) || 13 })} />
          </label>
          <label className="field">
            <span className="field-label">数据表浏览每页行数</span>
            <input className="input-control mono" type="number" min={50} max={2000} value={preferences.pageSize} onChange={e => onSavePreferences({ pageSize: Number(e.target.value) || 200 })} />
          </label>
          <label className="field">
            <span className="field-label">查询结果最大行数</span>
            <input className="input-control mono" type="number" min={1000} max={200000} value={preferences.maxQueryRows} onChange={e => onSavePreferences({ maxQueryRows: Number(e.target.value) || 50000 })} />
          </label>
        </div>
        <div className="row" style={{ gap: 18 }}>
          <label className="checkbox-label">
            <input type="checkbox" checked={preferences.highContrast} onChange={e => onSavePreferences({ highContrast: e.target.checked })} />
            高对比度辅助文字
          </label>
          <label className="checkbox-label">
            <input type="checkbox" checked={preferences.confirmProdWrite} onChange={e => onSavePreferences({ confirmProdWrite: e.target.checked })} />
            执行危险 SQL 前二次确认
          </label>
        </div>
      </div>

      <div className="card stack" style={{ gap: 10 }}>
        <div className="card-title">连接配置导入 / 导出（自动脱敏，不含密码）</div>
        <div className="row" style={{ gap: 8 }}>
          <button
            type="button"
            className="btn"
            onClick={async () => {
              const res = await bridge.exportConnections()
              if (!res.canceled) onNotify(`已导出 ${res.count} 条连接配置（不含明文密码）`)
            }}
          >
            <Download size={14} /> 导出连接 JSON
          </button>
          <button
            type="button"
            className="btn"
            onClick={async () => {
              const res = await bridge.importConnections()
              if (!res.canceled) {
                onNotify(`导入完成：新增 ${res.added} 条，跳过重复 ${res.skipped} 条`)
                onImportExportDone()
              }
            }}
          >
            <Upload size={14} /> 导入连接 JSON
          </button>
        </div>
      </div>

      <div className="card stack" style={{ gap: 10 }}>
        <div className="between">
          <div className="card-title">数据库驱动运行态诊断</div>
          <button type="button" className="btn btn-sm" onClick={probe}><RefreshCw size={12} /> 重新检测</button>
        </div>
        {appInfo && (
          <div className="dim mono" style={{ fontSize: 12 }}>
            WYL DB v{appInfo.version} · Electron {appInfo.electron} · Node {appInfo.node} · {appInfo.platform}/{appInfo.arch}
          </div>
        )}
        {drivers && Object.entries(drivers).map(([name, info]) => (
          <div key={name} className="inspector-kv" style={{ borderBottom: '1px solid var(--thin)', padding: '6px 0' }}>
            <span className="mono">{name}</span>
            <span className={info.ok ? 'green' : info.optional ? 'amber' : 'red'}>{info.ok ? '✅ ' : info.optional ? '⚠️ ' : '❌ '}{info.detail}</span>
          </div>
        ))}
        <Notice tone="blue">
          已内置 MySQL、达梦 DM8、人大金仓 KingbaseES、虚谷 XuguDB 四个数据库的 Node 原生驱动及多个官方 JDBC JAR 版本，可在「新建/编辑连接 → 数据库驱动」下拉框中直接切换。
        </Notice>
      </div>
    </div>
  )
}
