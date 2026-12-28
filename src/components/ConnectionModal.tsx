import React, { useEffect, useState } from 'react'
import { CheckCircle2, Loader2, Plug, ShieldAlert, X } from 'lucide-react'
import { DB_DEFAULT_PORT, DB_KIND_LABEL, type ConnectionGroup, type ConnectionProfile, type DbKind } from '../core/types.ts'
import { bridge, type DriverOption, type StoredConnection } from '../platform/bridge.ts'
import { Notice } from './UiPrimitives.tsx'

const CUSTOM_DRIVER_SENTINEL = '__custom__'

interface ConnectionModalProps {
  groups: ConnectionGroup[]
  initial?: StoredConnection | null
  initialError?: string
  defaultGroupId?: string
  onClose: () => void
  onSaved: (conn: StoredConnection) => void
}

export function ConnectionModal({ groups, initial, initialError, defaultGroupId, onClose, onSaved }: ConnectionModalProps) {
  const [kind, setKind] = useState<DbKind>(initial?.kind || 'mysql')
  const [name, setName] = useState(initial?.name || '')
  const [groupId, setGroupId] = useState(initial?.groupId || defaultGroupId || groups[0]?.id || 'dev')
  const [host, setHost] = useState(initial?.host || '127.0.0.1')
  const [port, setPort] = useState(String(initial?.port ?? DB_DEFAULT_PORT[initial?.kind || 'mysql']))
  const [username, setUsername] = useState(
    initial?.username || (initial?.kind === 'dm' || initial?.kind === 'xugu' ? 'SYSDBA' : initial?.kind === 'kingbase' ? 'system' : 'root'),
  )
  const [password, setPassword] = useState('')
  const [database, setDatabase] = useState(initial?.database || '')
  const [driverPath, setDriverPath] = useState(initial?.driverPath || '')
  const [driverCatalog, setDriverCatalog] = useState<Record<DbKind, DriverOption[]> | null>(null)
  const [javaReady, setJavaReady] = useState<boolean>(true)
  const [useCustomDriver, setUseCustomDriver] = useState<boolean>(() => {
    const d = initial?.driverPath || ''
    return !!d && !d.startsWith('node:') && !d.startsWith('jdbc:')
  })
  const [readOnly, setReadOnly] = useState(!!initial?.readOnly)
  const [rememberPassword, setRememberPassword] = useState(initial?.rememberPassword ?? true)
  const [ssl, setSsl] = useState(!!initial?.ssl)
  const [allowPublicKeyRetrieval, setAllowPublicKeyRetrieval] = useState(!!initial?.allowPublicKeyRetrieval)

  const [sshEnabled, setSshEnabled] = useState(!!initial?.ssh?.enabled)
  const [sshHost, setSshHost] = useState(initial?.ssh?.host || '')
  const [sshPort, setSshPort] = useState(String(initial?.ssh?.port ?? 22))
  const [sshUser, setSshUser] = useState(initial?.ssh?.username || 'root')
  const [sshAuth, setSshAuth] = useState<'password' | 'key'>(initial?.ssh?.authMethod || 'password')
  const [sshPassword, setSshPassword] = useState('')
  const [sshKeyPath, setSshKeyPath] = useState(initial?.ssh?.privateKeyPath || '')
  const [sshPassphrase, setSshPassphrase] = useState('')

  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [err, setErr] = useState(initialError || '')

  useEffect(() => {
    let alive = true
    bridge
      .listDrivers()
      .then(res => {
        if (!alive) return
        setDriverCatalog(res.drivers)
        setJavaReady(res.java.available)
        // Auto-select the recommended driver for new connections or empty selections
        const curKind = initial?.kind || 'mysql'
        const opts = res.drivers[curKind] || []
        const saved = initial?.driverPath || ''
        if (!saved && opts.length) {
          const rec = opts.find(o => o.recommended && o.available) || opts.find(o => o.available) || opts[0]
          if (rec) setDriverPath(rec.id)
        }
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  function switchKind(next: DbKind) {
    if (next === kind) return
    const prevDefaultPort = String(DB_DEFAULT_PORT[kind])
    const prevDefaultUser = kind === 'dm' || kind === 'xugu' ? 'SYSDBA' : kind === 'kingbase' ? 'system' : 'root'
    const prevDefaultDb = kind === 'kingbase' ? 'test' : kind === 'xugu' ? 'SYSTEM' : ''
    setKind(next)
    if (!initial || port.trim() === '' || port.trim() === prevDefaultPort) {
      setPort(String(DB_DEFAULT_PORT[next]))
    }
    if (!initial || username.trim() === '' || username.trim() === prevDefaultUser) {
      setUsername(next === 'dm' || next === 'xugu' ? 'SYSDBA' : next === 'kingbase' ? 'system' : 'root')
    }
    if (!initial || database.trim() === '' || database.trim() === prevDefaultDb) {
      setDatabase(next === 'kingbase' ? 'test' : next === 'xugu' ? 'SYSTEM' : '')
    }
    // Switch driver dropdown to the recommended option for the new database kind
    const opts = driverCatalog?.[next] || []
    const rec = opts.find(o => o.recommended && o.available) || opts.find(o => o.available) || opts[0]
    setUseCustomDriver(false)
    setDriverPath(rec?.id || '')
    setTestMsg(null)
  }

  function buildProfile(override?: Partial<ConnectionProfile>): Partial<ConnectionProfile> {
    return {
      id: initial?.id,
      kind,
      name: name.trim() || `${DB_KIND_LABEL[kind]}-${host}:${port}`,
      groupId,
      host: host.trim(),
      port: Number(port) || DB_DEFAULT_PORT[kind],
      username: username.trim(),
      database: kind === 'dm' ? '' : database.trim(),
      driverPath: driverPath.trim() || undefined,
      readOnly,
      rememberPassword,
      ssl,
      allowPublicKeyRetrieval: kind === 'mysql' ? allowPublicKeyRetrieval : false,
      ssh: sshEnabled
        ? {
            enabled: true,
            host: sshHost.trim(),
            port: Number(sshPort) || 22,
            username: sshUser.trim(),
            authMethod: sshAuth,
            privateKeyPath: sshKeyPath.trim(),
          }
        : undefined,
      createdAt: initial?.createdAt,
      ...override,
    }
  }

  async function handleTest(override?: Partial<ConnectionProfile>) {
    setErr('')
    setTestMsg(null)
    setTesting(true)
    try {
      const profile = buildProfile(override)
      const res = await bridge.testSession({
        profile,
        password: password !== '' ? password : initial?.hasStoredPassword ? undefined : '',
        sshPassword: sshPassword || undefined,
        sshPassphrase: sshPassphrase || undefined,
      })
      const extras = [
        res.info.compatMode ? `兼容模式: ${res.info.compatMode}` : '',
        res.info.lengthInChar !== undefined ? `LENGTH_IN_CHAR=${res.info.lengthInChar ? 1 : 0}` : '',
        res.info.charset ? res.info.charset : '',
      ]
        .filter(Boolean)
        .join(' · ')
      setTestMsg({ ok: true, text: `连接成功（${res.latencyMs} ms）· ${res.info.version}${extras ? ` · ${extras}` : ''}` })
    } catch (e: any) {
      setTestMsg({ ok: false, text: e?.message || String(e) })
    } finally {
      setTesting(false)
    }
  }

  async function handleSave() {
    setErr('')
    if (!host.trim() || !username.trim()) {
      setErr('请填写主机地址和用户名')
      return
    }
    setSaving(true)
    try {
      const profile = buildProfile()
      const saved = await bridge.saveConnection({
        profile,
        password: rememberPassword ? (password !== '' ? password : initial?.hasStoredPassword ? undefined : '') : undefined,
        sshPassword: sshEnabled && sshPassword ? sshPassword : undefined,
        sshPassphrase: sshEnabled && sshPassphrase ? sshPassphrase : undefined,
      })
      onSaved(saved)
    } catch (e: any) {
      setErr(e?.message || String(e))
    } finally {
      setSaving(false)
    }
  }

  const groupEnv = groups.find(g => g.id === groupId)?.envKind

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-panel" style={{ width: 640, maxWidth: '94vw' }} onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <div className="row" style={{ gap: 8 }}>
            <Plug size={17} className="green" />
            <strong>{initial ? '编辑数据库连接' : '新建数据库连接'}</strong>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭"><X size={16} /></button>
        </div>

        <div className="modal-body stack" style={{ gap: 12 }}>
          <div>
            <div className="field-label" style={{ marginBottom: 6 }}>数据库类型</div>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              {(['mysql', 'dm', 'kingbase', 'xugu'] as DbKind[]).map(k => (
                <button
                  key={k}
                  type="button"
                  className={`btn ${kind === k ? 'btn-primary' : ''}`}
                  style={{ flex: '1 1 120px', justifyContent: 'center' }}
                  onClick={() => switchKind(k)}
                >
                  <span className={`db-badge ${k}`}>{k === 'mysql' ? 'My' : k === 'dm' ? 'DM' : k === 'xugu' ? 'XG' : 'KB'}</span>
                  {DB_KIND_LABEL[k]}
                </button>
              ))}
            </div>
          </div>

          <div className="grid-2">
            <label className="field">
              <span className="field-label">连接名称</span>
              <input className="input-control" value={name} onChange={e => setName(e.target.value)} placeholder="例如：订单库-测试" />
            </label>
            <label className="field">
              <span className="field-label">环境分组</span>
              <select className="select-control" value={groupId} onChange={e => setGroupId(e.target.value)}>
                {groups.map(g => (
                  <option key={g.id} value={g.id}>{g.name}</option>
                ))}
              </select>
            </label>
          </div>

          <div className="grid-3">
            <label className="field" style={{ gridColumn: 'span 2' }}>
              <span className="field-label">主机地址</span>
              <input className="input-control mono" value={host} onChange={e => setHost(e.target.value)} placeholder="127.0.0.1" />
            </label>
            <label className="field">
              <span className="field-label">端口（默认 {DB_DEFAULT_PORT[kind]}）</span>
              <input className="input-control mono" value={port} onChange={e => setPort(e.target.value)} placeholder={String(DB_DEFAULT_PORT[kind])} />
            </label>
          </div>

          <div className="grid-3">
            <label className="field">
              <span className="field-label">用户名</span>
              <input className="input-control mono" value={username} onChange={e => setUsername(e.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">密码{initial?.hasStoredPassword ? '（已保存，留空保留）' : ''}</span>
              <input className="input-control mono" type="password" value={password} onChange={e => setPassword(e.target.value)} placeholder="••••••" />
            </label>
            <label className="field">
              <span className="field-label">{kind === 'dm' ? '模式（连接后切换）' : '默认数据库'}</span>
              <input
                className="input-control mono"
                disabled={kind === 'dm'}
                value={kind === 'dm' ? '' : database}
                onChange={e => setDatabase(e.target.value)}
                placeholder={kind === 'dm' ? 'DM 无库层级' : kind === 'xugu' ? 'SYSTEM' : kind === 'kingbase' ? 'test' : '可留空'}
              />
            </label>
          </div>

          {/* Unified Driver Selector Dropdown across all 4 DB kinds */}
          <div className="field">
            <span className="field-label">数据库驱动{driverCatalog?.[kind]?.length ? `（共 ${driverCatalog[kind].length} 个可用）` : ''}</span>
            <select
              className="select-control mono"
              value={useCustomDriver ? CUSTOM_DRIVER_SENTINEL : driverPath}
              onChange={e => {
                const v = e.target.value
                if (v === CUSTOM_DRIVER_SENTINEL) {
                  setUseCustomDriver(true)
                  setDriverPath('')
                } else {
                  setUseCustomDriver(false)
                  setDriverPath(v)
                }
              }}
            >
              {(driverCatalog?.[kind] || []).map(opt => (
                <option key={opt.id} value={opt.id} disabled={!opt.available}>
                  {opt.label}{opt.note ? `（${opt.note}）` : ''}
                </option>
              ))}
              <option value={CUSTOM_DRIVER_SENTINEL}>自定义驱动文件（.jar / Node 模块）…</option>
            </select>
            {useCustomDriver && (
              <div className="row" style={{ gap: 8, marginTop: 6 }}>
                <input
                  className="input-control mono"
                  style={{ flex: 1 }}
                  value={driverPath}
                  onChange={e => setDriverPath(e.target.value)}
                  placeholder="选择本地 JDBC .jar 或官方 Node.js 驱动入口文件"
                />
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={async () => {
                    const fp = await bridge.openFileDialog({
                      title: '选择数据库驱动文件',
                      filters: [{ name: '驱动文件', extensions: ['jar', 'js', 'cjs', 'mjs', 'node'] }],
                    })
                    if (fp) setDriverPath(fp)
                  }}
                >
                  浏览…
                </button>
              </div>
            )}
            {!javaReady && (driverCatalog?.[kind] || []).some(o => o.runtime === 'jdbc') && (
              <div className="amber" style={{ fontSize: 11.5, marginTop: 4 }}>
                未检测到 Java 运行环境（JRE 8+），JDBC 驱动选项暂不可用。
              </div>
            )}
          </div>

          <div className="row" style={{ gap: 18, flexWrap: 'wrap' }}>
            <label className="checkbox-label">
              <input type="checkbox" checked={rememberPassword} onChange={e => setRememberPassword(e.target.checked)} />
              加密保存密码（AES-256-GCM 凭据库）
            </label>
            <label className="checkbox-label">
              <input type="checkbox" checked={readOnly} onChange={e => setReadOnly(e.target.checked)} />
              只读保护（禁止写入与 DDL）
            </label>
            <label className="checkbox-label">
              <input type="checkbox" checked={ssl} onChange={e => setSsl(e.target.checked)} />
              启用 SSL
            </label>
            {kind === 'mysql' && (
              <label className="checkbox-label" title="MySQL 8+ caching_sha2_password 非 TLS 连接需显式允许获取 RSA 公钥（仅建议本机/可信内网）">
                <input type="checkbox" checked={allowPublicKeyRetrieval} onChange={e => setAllowPublicKeyRetrieval(e.target.checked)} />
                允许获取公钥 (allowPublicKeyRetrieval)
              </label>
            )}
            <label className="checkbox-label">
              <input type="checkbox" checked={sshEnabled} onChange={e => setSshEnabled(e.target.checked)} />
              通过 SSH 隧道
            </label>
          </div>

          {groupEnv === 'prod' && !readOnly && (
            <Notice tone="amber">
              <ShieldAlert size={14} style={{ display: 'inline', verticalAlign: '-2px', marginRight: 4 }} />
              该连接属于生产环境分组，建议开启「只读保护」；执行 DROP / TRUNCATE / 无 WHERE 写操作前系统也会弹出二次确认。
            </Notice>
          )}

          {sshEnabled && (
            <div className="card stack" style={{ gap: 10 }}>
              <div className="card-title">SSH 跳板隧道</div>
              <div className="grid-3">
                <label className="field" style={{ gridColumn: 'span 2' }}>
                  <span className="field-label">SSH 主机</span>
                  <input className="input-control mono" value={sshHost} onChange={e => setSshHost(e.target.value)} placeholder="bastion.example.com" />
                </label>
                <label className="field">
                  <span className="field-label">SSH 端口</span>
                  <input className="input-control mono" value={sshPort} onChange={e => setSshPort(e.target.value)} />
                </label>
              </div>
              <div className="grid-3">
                <label className="field">
                  <span className="field-label">SSH 用户</span>
                  <input className="input-control mono" value={sshUser} onChange={e => setSshUser(e.target.value)} />
                </label>
                <label className="field">
                  <span className="field-label">认证方式</span>
                  <select className="select-control" value={sshAuth} onChange={e => setSshAuth(e.target.value as 'password' | 'key')}>
                    <option value="password">密码</option>
                    <option value="key">私钥文件</option>
                  </select>
                </label>
                {sshAuth === 'password' ? (
                  <label className="field">
                    <span className="field-label">SSH 密码</span>
                    <input className="input-control mono" type="password" value={sshPassword} onChange={e => setSshPassword(e.target.value)} />
                  </label>
                ) : (
                  <label className="field">
                    <span className="field-label">私钥口令（可选）</span>
                    <input className="input-control mono" type="password" value={sshPassphrase} onChange={e => setSshPassphrase(e.target.value)} />
                  </label>
                )}
              </div>
              {sshAuth === 'key' && (
                <div className="row" style={{ gap: 8 }}>
                  <input className="input-control mono" style={{ flex: 1 }} value={sshKeyPath} onChange={e => setSshKeyPath(e.target.value)} placeholder="~/.ssh/id_ed25519" />
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={async () => {
                      const fp = await bridge.openFileDialog({ title: '选择 SSH 私钥' })
                      if (fp) setSshKeyPath(fp)
                    }}
                  >
                    浏览…
                  </button>
                </div>
              )}
            </div>
          )}

          {testMsg && (
            <Notice tone={testMsg.ok ? 'green' : 'red'}>
              <div className="between" style={{ gap: 10 }}>
                <span>
                  {testMsg.ok && <CheckCircle2 size={14} style={{ display: 'inline', verticalAlign: '-2px', marginRight: 4 }} />}
                  {testMsg.text}
                </span>
                {!testMsg.ok && kind === 'mysql' && !allowPublicKeyRetrieval && testMsg.text.includes('PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED') && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      setAllowPublicKeyRetrieval(true)
                      handleTest({ allowPublicKeyRetrieval: true })
                    }}
                  >
                    允许并重试
                  </button>
                )}
              </div>
            </Notice>
          )}
          {err && (
            <Notice tone="red">
              <div className="between" style={{ gap: 10 }}>
                <span>{err}</span>
                {kind === 'mysql' && !allowPublicKeyRetrieval && err.includes('PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED') && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      setAllowPublicKeyRetrieval(true)
                      handleTest({ allowPublicKeyRetrieval: true })
                    }}
                  >
                    勾选并测试
                  </button>
                )}
              </div>
            </Notice>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn" onClick={() => handleTest()} disabled={testing}>
            {testing ? <Loader2 size={14} className="spin" /> : null}
            测试连接
          </button>
          <div className="row" style={{ gap: 8 }}>
            <button type="button" className="btn" onClick={onClose}>取消</button>
            <button type="button" className="btn btn-primary" onClick={handleSave} disabled={saving}>
              保存连接
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
