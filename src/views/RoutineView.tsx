import React, { useEffect, useState } from 'react'
import { Play, RefreshCw } from 'lucide-react'
import { dbKindShort } from '../core/sqlTools.ts'
import { OBJECT_TYPE_LABEL, type ObjectType } from '../core/types.ts'
import { bridge, type LiveSessionInfo, type StoredConnection } from '../platform/bridge.ts'
import { Notice, Tag } from '../components/UiPrimitives.tsx'

interface RoutineViewProps {
  profile: StoredConnection
  session: LiveSessionInfo | null
  schema?: string
  name: string
  objectType: ObjectType
  onNotify: (msg: string) => void
}

export function RoutineView({ profile, session, schema, name, objectType, onNotify }: RoutineViewProps) {
  const [ddl, setDdl] = useState('')
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState('')
  const [okMsg, setOkMsg] = useState('')

  async function load() {
    if (!session) return
    setLoading(true)
    setErr('')
    setOkMsg('')
    try {
      const txt = await bridge.objectDdl(session.sessionId, { catalog: schema, schema, name, type: objectType })
      setDdl(txt)
    } catch (e: any) {
      setErr(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
  }, [session?.sessionId, schema, name, objectType])

  async function compile() {
    if (!session || !ddl.trim()) return
    setErr('')
    setOkMsg('')
    try {
      const clean = ddl.trim().replace(/;\s*$/, '')
      const res = await bridge.runScript({ sessionId: session.sessionId, script: clean, mode: 'all', confirmDangerous: true })
      const failed = res.results.find(r => r.error)
      if (failed) setErr(failed.error || '编译失败')
      else {
        setOkMsg('对象定义已重新执行 / 编译成功')
        onNotify(`${name} 保存成功`)
      }
    } catch (e: any) {
      setErr(e?.message || String(e))
    }
  }

  return (
    <div className="sql-workspace">
      <div className="term-toolbar">
        <div className="row" style={{ gap: 8 }}>
          <span className={`db-badge ${profile.kind}`}>{dbKindShort(profile.kind)}</span>
          <Tag tone="purple">{OBJECT_TYPE_LABEL[objectType]}</Tag>
          <strong>{schema ? `${schema}.${name}` : name}</strong>
        </div>
        <div className="row" style={{ gap: 6 }}>
          <button type="button" className="btn btn-sm" onClick={load} disabled={loading}><RefreshCw size={12} /> 刷新</button>
          <button type="button" className="btn btn-sm btn-primary" disabled={!session || profile.readOnly} onClick={compile}><Play size={12} /> 执行 / 编译</button>
        </div>
      </div>
      {err && <div style={{ padding: '8px 12px' }}><Notice tone="red">{err}</Notice></div>}
      {okMsg && <div style={{ padding: '8px 12px' }}><Notice tone="green">{okMsg}</Notice></div>}
      <textarea
        className="textarea-control mono"
        style={{ flex: 1, border: 0, borderRadius: 0, resize: 'none', padding: 14, fontSize: 13, lineHeight: 1.55 }}
        value={ddl}
        onChange={e => setDdl(e.target.value)}
        spellCheck={false}
      />
    </div>
  )
}
