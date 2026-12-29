import React, { useEffect, useMemo, useState } from 'react'
import {
  Eye,
  KeyRound,
  Lock,
  LockOpen,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Shield,
  ShieldPlus,
  Trash2,
  User,
  UserMinus,
  Users,
} from 'lucide-react'
import {
  DB_KIND_LABEL,
  type AlterUserInput,
  type CreateUserInput,
  type DbGrantEntry,
  type DbKind,
  type DbUserDetail,
  type DbUserSummary,
  type GrantRevokeInput,
  type GrantScope,
} from '../core/types.ts'
import { bridge, type LiveSessionInfo, type StoredConnection } from '../platform/bridge.ts'
import { CopyButton, EmptyState, Modal, Notice, Tag } from '../components/UiPrimitives.tsx'

interface UsersViewProps {
  connections: StoredConnection[]
  sessions: Record<string, LiveSessionInfo>
  initialProfileId?: string
  initialSeq?: number
  onNotify: (msg: string) => void
}

const SCOPE_LABEL: Record<GrantScope, string> = {
  global: '全局',
  database: '数据库',
  schema: '模式',
  table: '表',
  role: '角色',
}

const SCOPE_OPTIONS_BY_KIND: Record<DbKind, GrantScope[]> = {
  mysql: ['database', 'table', 'global', 'role'],
  dm: ['role', 'global', 'table'],
  kingbase: ['role', 'database', 'schema', 'table'],
  xugu: ['role', 'global', 'table'],
}

function userDisplay(u: DbUserSummary): string {
  return u.host ? `${u.name}@${u.host}` : u.name
}

function sortUsers(list: DbUserSummary[]): DbUserSummary[] {
  return [...list].sort(
    (a, b) =>
      Number(!!a.system) - Number(!!b.system) ||
      Number(!!a.locked) - Number(!!b.locked) ||
      userDisplay(a).localeCompare(userDisplay(b)),
  )
}

export function UsersView({ connections, sessions, initialProfileId, initialSeq, onNotify }: UsersViewProps) {
  const openProfiles = useMemo(() => connections.filter(c => !!sessions[c.id]), [connections, sessions])
  const [profileId, setProfileId] = useState<string>(() => {
    if (initialProfileId && sessions[initialProfileId]) return initialProfileId
    return openProfiles[0]?.id || ''
  })
  const [users, setUsers] = useState<DbUserSummary[]>([])
  const [loadingList, setLoadingList] = useState(false)
  const [listError, setListError] = useState('')
  const [search, setSearch] = useState('')
  const [hideSystem, setHideSystem] = useState(false)

  const [selectedId, setSelectedId] = useState<string>('')
  const [detail, setDetail] = useState<DbUserDetail | null>(null)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [subTab, setSubTab] = useState<'grants' | 'roles' | 'raw'>('grants')
  const [actionError, setActionError] = useState('')
  const listReqRef = React.useRef(0)
  const detailReqRef = React.useRef(0)

  // Quick role grant input
  const [quickRole, setQuickRole] = useState('')

  // Modals
  const [createOpen, setCreateOpen] = useState(false)
  const [pwdModalOpen, setPwdModalOpen] = useState(false)
  const [propsModalOpen, setPropsModalOpen] = useState(false)
  const [grantModalOpen, setGrantModalOpen] = useState(false)
  const [grantModalInitial, setGrantModalInitial] = useState<{ scope: GrantScope; target?: string; targetSchema?: string; targetObject?: string } | null>(null)
  const [dropModalOpen, setDropModalOpen] = useState(false)
  const [dropCascade, setDropCascade] = useState(false)
  const [dropPreview, setDropPreview] = useState<string[]>([])
  const [revokeTarget, setRevokeTarget] = useState<{ entry: DbGrantEntry; sql: string; input: GrantRevokeInput } | null>(null)
  const [busy, setBusy] = useState(false)

  // Sync profileId only when caller explicitly opens UsersView for a connection
  useEffect(() => {
    if (initialProfileId && sessions[initialProfileId]) {
      setProfileId(initialProfileId)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialProfileId, initialSeq])

  // Fall back if current session closes
  useEffect(() => {
    if (profileId && sessions[profileId]) return
    if (openProfiles[0]) setProfileId(openProfiles[0].id)
    else setProfileId('')
  }, [openProfiles, profileId, sessions])

  const activeProfile = connections.find(c => c.id === profileId)
  const activeSession = profileId ? sessions[profileId] : undefined
  const readOnly = !!activeProfile?.readOnly

  async function refreshUsers(selectAfter?: string) {
    const reqId = ++listReqRef.current
    if (!activeSession) {
      setUsers([])
      setDetail(null)
      return
    }
    setLoadingList(true)
    setListError('')
    try {
      const list = sortUsers(await bridge.listUsers(activeSession.sessionId))
      if (reqId !== listReqRef.current) return
      setUsers(list)
      const targetId = selectAfter || (list.some(u => u.id === selectedId) ? selectedId : list[0]?.id || '')
      setSelectedId(targetId)
      if (!targetId) setDetail(null)
    } catch (e: any) {
      if (reqId !== listReqRef.current) return
      setListError(e?.message || String(e))
      setUsers([])
      setDetail(null)
    } finally {
      if (reqId === listReqRef.current) setLoadingList(false)
    }
  }

  async function loadDetail(user: DbUserSummary | undefined) {
    const reqId = ++detailReqRef.current
    if (!activeSession || !user) {
      setDetail(null)
      return
    }
    setLoadingDetail(true)
    setActionError('')
    try {
      const d = await bridge.getUserDetail(activeSession.sessionId, { name: user.name, host: user.host })
      if (reqId !== detailReqRef.current) return
      setDetail(d)
    } catch (e: any) {
      if (reqId !== detailReqRef.current) return
      setActionError(e?.message || String(e))
      setDetail(null)
    } finally {
      if (reqId === detailReqRef.current) setLoadingDetail(false)
    }
  }

  useEffect(() => {
    setUsers([])
    setListError('')
    setSelectedId('')
    setDetail(null)
    setActionError('')
    if (activeSession) refreshUsers()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSession?.sessionId])

  const selectedUser = useMemo(() => users.find(u => u.id === selectedId), [users, selectedId])

  useEffect(() => {
    if (selectedUser && activeSession) loadDetail(selectedUser)
  }, [selectedUser?.id, activeSession?.sessionId])

  useEffect(() => {
    if (!dropModalOpen || !selectedUser || !activeSession) return
    bridge
      .previewDropUser(activeSession.kind, { name: selectedUser.name, host: selectedUser.host, cascade: dropCascade })
      .then(r => setDropPreview(r.statements))
      .catch(() => setDropPreview([]))
  }, [dropModalOpen, dropCascade, selectedUser?.id, activeSession?.kind])

  const filteredUsers = useMemo(() => {
    const q = search.trim().toLowerCase()
    return users.filter(u => {
      if (hideSystem && u.system) return false
      if (!q) return true
      return (
        u.name.toLowerCase().includes(q) ||
        (u.host || '').toLowerCase().includes(q) ||
        (u.roles || []).some(r => r.toLowerCase().includes(q))
      )
    })
  }, [users, search, hideSystem])

  const lockedCount = useMemo(() => users.filter(u => u.locked).length, [users])

  const isCurrentLogin = useMemo(() => {
    if (!selectedUser || !activeSession?.info.currentUser) return false
    const cu = activeSession.info.currentUser
    if (activeSession.kind === 'mysql') {
      const cuName = cu.split('@')[0]
      return selectedUser.name === cuName
    }
    return selectedUser.name.toUpperCase() === cu.toUpperCase()
  }, [selectedUser, activeSession])

  async function toggleLock() {
    if (!activeSession || !selectedUser || readOnly) return
    setActionError('')
    const nextLocked = !selectedUser.locked
    const label = activeSession.kind === 'kingbase' ? (nextLocked ? '禁止登录 (NOLOGIN)' : '允许登录 (LOGIN)') : nextLocked ? '锁定' : '解锁'
    if (!window.confirm(`确定要${label}账户 ${userDisplay(selectedUser)} 吗？`)) return
    setBusy(true)
    try {
      await bridge.alterUser(activeSession.sessionId, {
        name: selectedUser.name,
        host: selectedUser.host,
        locked: nextLocked,
      })
      onNotify(`已${label}账户 ${userDisplay(selectedUser)}`)
      await refreshUsers(selectedUser.id)
      await loadDetail({ ...selectedUser, locked: nextLocked })
    } catch (e: any) {
      setActionError(e?.message || String(e))
    } finally {
      setBusy(false)
    }
  }

  async function prepareRevoke(entry: DbGrantEntry) {
    if (!activeSession || !selectedUser) return
    let targetSchema: string | undefined
    let targetObject: string | undefined
    if (entry.scope === 'table') {
      const dot = entry.target.indexOf('.')
      if (dot > 0) {
        targetSchema = entry.target.slice(0, dot)
        targetObject = entry.target.slice(dot + 1)
      } else {
        targetObject = entry.target
      }
    }
    const input: GrantRevokeInput = {
      action: 'revoke',
      userName: selectedUser.name,
      userHost: selectedUser.host,
      scope: entry.scope,
      target: entry.scope === 'table' ? undefined : entry.target,
      targetSchema,
      targetObject,
      privileges: entry.privileges,
    }
    try {
      const res = await bridge.previewGrantRevoke(activeSession.kind, input)
      setRevokeTarget({ entry, sql: res.statements.join(';\n'), input })
    } catch (e: any) {
      setActionError(e?.message || String(e))
    }
  }

  async function confirmRevoke() {
    if (!activeSession || !selectedUser || !revokeTarget) return
    setBusy(true)
    setActionError('')
    try {
      await bridge.grantRevoke(activeSession.sessionId, revokeTarget.input)
      onNotify('已回收所选权限')
      setRevokeTarget(null)
      await loadDetail(selectedUser)
      await refreshUsers(selectedUser.id)
    } catch (e: any) {
      setActionError(e?.message || String(e))
    } finally {
      setBusy(false)
    }
  }

  async function grantQuickRole() {
    if (!activeSession || !selectedUser || !quickRole.trim()) return
    setBusy(true)
    setActionError('')
    try {
      await bridge.grantRevoke(activeSession.sessionId, {
        action: 'grant',
        userName: selectedUser.name,
        userHost: selectedUser.host,
        scope: 'role',
        privileges: [quickRole.trim()],
      })
      onNotify(`已授予角色 ${quickRole.trim()}`)
      setQuickRole('')
      await loadDetail(selectedUser)
      await refreshUsers(selectedUser.id)
    } catch (e: any) {
      setActionError(e?.message || String(e))
    } finally {
      setBusy(false)
    }
  }

  async function revokeRole(roleName: string) {
    if (!activeSession || !selectedUser) return
    const input: GrantRevokeInput = {
      action: 'revoke',
      userName: selectedUser.name,
      userHost: selectedUser.host,
      scope: 'role',
      privileges: [roleName],
    }
    try {
      const res = await bridge.previewGrantRevoke(activeSession.kind, input)
      setRevokeTarget({
        entry: { statement: res.statements[0], scope: 'role', target: roleName, privileges: [roleName] },
        sql: res.statements.join(';\n'),
        input,
      })
    } catch (e: any) {
      setActionError(e?.message || String(e))
    }
  }

  if (!openProfiles.length) {
    return (
      <div className="work-scroll stack" style={{ padding: 20 }}>
        <div className="page-head">
          <div>
            <h2 className="page-title">用户与权限管理</h2>
            <div className="page-hint">统一管理 MySQL、达梦 DM8、人大金仓 KingbaseES 与虚谷 XuguDB 的数据库账户、角色与权限。</div>
          </div>
        </div>
        <div className="card empty-center" style={{ minHeight: 280 }}>
          <Users size={36} className="dim" />
          <div style={{ fontSize: 15, color: 'var(--text)' }}>当前没有已连接的数据库会话</div>
          <div className="dim" style={{ fontSize: 12.5 }}>请先在左侧连接树点击连接目标数据库，然后重新打开用户管理。</div>
        </div>
      </div>
    )
  }

  return (
    <div className="work-scroll stack" style={{ padding: 16, gap: 14 }}>
      <div className="page-head" style={{ flexWrap: 'wrap', gap: 10 }}>
        <div style={{ minWidth: 220 }}>
          <h2 className="page-title">用户与权限管理</h2>
          <div className="page-hint">管理账户、密码、锁定状态、角色与库/模式/表权限。</div>
        </div>
        <div className="row" style={{ gap: 8, flexWrap: 'nowrap', flexShrink: 0 }}>
          <select
            className="select-control mono"
            style={{ width: 280 }}
            value={profileId}
            onChange={e => setProfileId(e.target.value)}
            aria-label="选择数据库会话"
            title={activeProfile ? `${activeProfile.host}:${activeProfile.port}` : undefined}
          >
            {openProfiles.map(p => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.host}:{p.port} · {DB_KIND_LABEL[p.kind]})
              </option>
            ))}
          </select>
          <button type="button" className="btn" style={{ whiteSpace: 'nowrap', flexShrink: 0 }} onClick={() => refreshUsers()} disabled={loadingList}>
            <RefreshCw size={14} className={loadingList ? 'spin' : ''} /> 刷新
          </button>
          <button
            type="button"
            className="btn btn-primary"
            style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
            disabled={!activeSession || readOnly}
            onClick={() => setCreateOpen(true)}
          >
            <Plus size={14} /> 新建用户
          </button>
        </div>
      </div>

      {readOnly && <Notice tone="amber">当前连接已设为只读模式，仅支持查看用户与权限信息，所有变更操作已禁用。</Notice>}
      {listError && <Notice tone="red">读取用户列表失败：{listError}</Notice>}
      {actionError && <Notice tone="red">{actionError}</Notice>}

      <div className="row" style={{ gap: 12, alignItems: 'stretch', flex: 1, minHeight: 420, flexWrap: 'nowrap' }}>
        {/* Left: User list */}
        <div className="card" style={{ width: 292, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 10, padding: 12 }}>
          <div className="search-box">
            <Search size={13} />
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder="搜索用户名 / 主机 / 角色" />
          </div>

          <div className="between" style={{ fontSize: 12 }}>
            <span className="dim">
              共 <strong className="mono" style={{ color: 'var(--text)' }}>{users.length}</strong> 个账户
              {lockedCount > 0 ? ` · 锁定 ${lockedCount}` : ''}
            </span>
            <label className="checkbox-label" style={{ fontSize: 11.5 }}>
              <input type="checkbox" checked={hideSystem} onChange={e => setHideSystem(e.target.checked)} />
              隐藏系统
            </label>
          </div>

          <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 2 }}>
            {loadingList && !users.length && <div className="dim" style={{ padding: 12, fontSize: 12 }}>加载中…</div>}
            {!loadingList && !filteredUsers.length && (
              <div className="dim" style={{ padding: 16, fontSize: 12, textAlign: 'center' }}>无匹配用户</div>
            )}
            {filteredUsers.map(u => (
              <div
                key={u.id}
                className={`obj-tree-node ${selectedId === u.id ? 'selected' : ''}`}
                onClick={() => setSelectedId(u.id)}
                title={userDisplay(u)}
              >
                {u.locked ? (
                  <Lock size={13} className="red" style={{ flexShrink: 0 }} />
                ) : u.isSuper ? (
                  <Shield size={13} className="amber" style={{ flexShrink: 0 }} />
                ) : (
                  <User size={13} className="dim" style={{ flexShrink: 0 }} />
                )}
                <span className="obj-name mono">{userDisplay(u)}</span>
                {u.isSuper && <Tag tone="amber">超管</Tag>}
                {u.locked && <Tag tone="red">{activeSession?.kind === 'kingbase' ? '禁登' : '锁定'}</Tag>}
                {u.system && !u.isSuper && <Tag tone="gray">系统</Tag>}
              </div>
            ))}
          </div>
        </div>

        {/* Right: User detail */}
        <div className="card" style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 14, padding: 16, overflowY: 'auto' }}>
          {!selectedUser ? (
            <EmptyState icon={<Users size={30} />} title="请选择左侧用户" description="选中任意账户后，在此查看其属性、角色与授权明细。" />
          ) : (
            <>
              <div className="between" style={{ gap: 12, flexWrap: 'wrap', paddingBottom: 12, borderBottom: '1px solid var(--thin)' }}>
                <div className="stack" style={{ gap: 6 }}>
                  <div className="row" style={{ gap: 8 }}>
                    <strong className="mono" style={{ fontSize: 17 }}>{userDisplay(selectedUser)}</strong>
                    {selectedUser.system && <Tag tone="gray">系统账户</Tag>}
                    {isCurrentLogin && <Tag tone="blue">当前登录</Tag>}
                    {selectedUser.isSuper && <Tag tone="amber">超级权限 / DBA</Tag>}
                    {selectedUser.locked ? (
                      <Tag tone="red">{activeSession?.kind === 'kingbase' ? '不可登录 (NOLOGIN)' : '已锁定'}</Tag>
                    ) : (
                      <Tag tone="green">正常</Tag>
                    )}
                    {selectedUser.passwordExpired && <Tag tone="amber">密码已过期</Tag>}
                  </div>
                  <div className="row dim" style={{ gap: 14, fontSize: 12 }}>
                    {selectedUser.authPlugin && <span>认证插件：<code className="mono">{selectedUser.authPlugin}</code></span>}
                    {selectedUser.defaultTablespace && <span>默认表空间：<code className="mono">{selectedUser.defaultTablespace}</code></span>}
                    {selectedUser.tempTablespace && <span>临时表空间：<code className="mono">{selectedUser.tempTablespace}</code></span>}
                    {selectedUser.connLimit != null && <span>最大连接：<code className="mono">{selectedUser.connLimit}</code></span>}
                    {selectedUser.validUntil && <span>有效期：<code className="mono">{selectedUser.validUntil}</code></span>}
                    {selectedUser.roles && selectedUser.roles.length > 0 && (
                      <span>角色：<code className="mono">{selectedUser.roles.join(', ')}</code></span>
                    )}
                  </div>
                </div>

                <div className="row" style={{ gap: 6 }}>
                  <button type="button" className="btn btn-sm" disabled={readOnly || busy} onClick={() => setPwdModalOpen(true)}>
                    <KeyRound size={13} /> 修改密码
                  </button>
                  <button type="button" className="btn btn-sm" disabled={readOnly || busy} onClick={toggleLock}>
                    {selectedUser.locked ? <LockOpen size={13} /> : <Lock size={13} />}
                    {activeSession?.kind === 'kingbase'
                      ? selectedUser.locked ? '允许登录' : '禁止登录'
                      : selectedUser.locked ? '解锁' : '锁定'}
                  </button>
                  {(activeSession?.kind === 'kingbase' || activeSession?.kind === 'dm') && (
                    <button type="button" className="btn btn-sm" disabled={readOnly || busy} onClick={() => setPropsModalOpen(true)}>
                      <Settings2 size={13} /> 属性
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    disabled={readOnly || busy}
                    onClick={() => { setDropCascade(false); setDropModalOpen(true) }}
                  >
                    <Trash2 size={13} /> 删除
                  </button>
                </div>
              </div>

              <div className="between" style={{ gap: 8, flexWrap: 'wrap' }}>
                <div className="subtabs" style={{ borderBottom: 0, gap: 14 }}>
                  <button type="button" className={`subtab-btn ${subTab === 'grants' ? 'active' : ''}`} style={{ whiteSpace: 'nowrap', fontSize: 13 }} onClick={() => setSubTab('grants')}>
                    权限明细 ({detail?.grants.length ?? 0})
                  </button>
                  <button type="button" className={`subtab-btn ${subTab === 'roles' ? 'active' : ''}`} style={{ whiteSpace: 'nowrap', fontSize: 13 }} onClick={() => setSubTab('roles')}>
                    角色成员 ({selectedUser.roles?.length ?? 0})
                  </button>
                  <button type="button" className={`subtab-btn ${subTab === 'raw' ? 'active' : ''}`} style={{ whiteSpace: 'nowrap', fontSize: 13 }} onClick={() => setSubTab('raw')}>
                    原始 SQL
                  </button>
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                  disabled={readOnly || busy || !activeSession}
                  onClick={() => { setGrantModalInitial(null); setGrantModalOpen(true) }}
                >
                  <ShieldPlus size={13} /> 授予权限 / 角色
                </button>
              </div>

              {loadingDetail && <div className="dim" style={{ fontSize: 12 }}>正在读取授权详情…</div>}

              {!loadingDetail && subTab === 'grants' && (
                detail?.grants.length ? (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th style={{ width: 64 }}>作用域</th>
                          <th style={{ width: 140 }}>目标对象</th>
                          <th>权限 / 角色</th>
                          <th style={{ width: 52 }}>转授</th>
                          <th style={{ width: 112 }}>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.grants.map((g, idx) => {
                          const isUsageOnly = g.scope === 'global' && g.privileges.length === 1 && g.privileges[0].toUpperCase() === 'USAGE'
                          return (
                            <tr key={`${g.scope}-${g.target}-${idx}`}>
                              <td style={{ padding: '9px 10px', whiteSpace: 'nowrap' }}>
                                <Tag tone={g.scope === 'global' ? 'amber' : g.scope === 'role' ? 'purple' : g.scope === 'table' ? 'green' : 'blue'}>
                                  {SCOPE_LABEL[g.scope]}
                                </Tag>
                              </td>
                              <td
                                className="mono"
                                style={{ padding: '9px 10px', maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                                title={g.target}
                              >
                                {g.target}
                              </td>
                              <td style={{ padding: '9px 10px' }}>
                                <div className="row" style={{ gap: 4 }}>
                                  {g.privileges.map(priv => (
                                    <span
                                      key={priv}
                                      className="mono"
                                      style={{
                                        fontSize: 11,
                                        padding: '1px 6px',
                                        borderRadius: 4,
                                        background: 'var(--input)',
                                        border: '1px solid var(--thin)',
                                        color: 'var(--text)',
                                        whiteSpace: 'nowrap',
                                      }}
                                    >
                                      {priv}
                                    </span>
                                  ))}
                                </div>
                              </td>
                              <td style={{ padding: '9px 10px', whiteSpace: 'nowrap' }}>{g.withGrantOption ? <Tag tone="amber">是</Tag> : <span className="dim">否</span>}</td>
                              <td style={{ padding: '9px 10px', whiteSpace: 'nowrap' }}>
                                {!isUsageOnly && (
                                  <div className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
                                    <button
                                      type="button"
                                      className="btn btn-sm"
                                      style={{ whiteSpace: 'nowrap' }}
                                      disabled={readOnly || busy}
                                      onClick={() => {
                                        if (g.scope === 'table') {
                                          const dot = g.target.indexOf('.')
                                          setGrantModalInitial({
                                            scope: 'table',
                                            targetSchema: dot > 0 ? g.target.slice(0, dot) : '',
                                            targetObject: dot > 0 ? g.target.slice(dot + 1) : g.target,
                                          })
                                        } else {
                                          setGrantModalInitial({ scope: g.scope, target: g.target })
                                        }
                                        setGrantModalOpen(true)
                                      }}
                                    >
                                      编辑
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn-sm"
                                      style={{ color: 'var(--red)', whiteSpace: 'nowrap' }}
                                      disabled={readOnly || busy}
                                      onClick={() => prepareRevoke(g)}
                                    >
                                      回收
                                    </button>
                                  </div>
                                )}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <EmptyState icon={<Shield size={24} />} title="暂无显式授权" description="点击右上角「授予权限 / 角色」为该用户分配权限。" />
                )
              )}

              {!loadingDetail && subTab === 'roles' && (
                <div className="stack" style={{ gap: 12 }}>
                  <div className="row" style={{ gap: 8 }}>
                    <input
                      className="input-control mono"
                      style={{ maxWidth: 260 }}
                      list="wyl-avail-roles"
                      value={quickRole}
                      onChange={e => setQuickRole(e.target.value)}
                      placeholder="输入或选择角色名…"
                      disabled={readOnly}
                    />
                    <datalist id="wyl-avail-roles">
                      {(detail?.availableRoles || []).map(r => <option key={r} value={r} />)}
                    </datalist>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={readOnly || busy || !quickRole.trim()}
                      onClick={grantQuickRole}
                    >
                      <Plus size={13} /> 授予角色
                    </button>
                  </div>

                  {(selectedUser.roles || []).length > 0 ? (
                    <div className="table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th>已授予角色</th>
                            <th style={{ width: 90 }}>操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(selectedUser.roles || []).map(r => (
                            <tr key={r}>
                              <td className="mono">{r}</td>
                              <td>
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  style={{ color: 'var(--red)' }}
                                  disabled={readOnly || busy}
                                  onClick={() => revokeRole(r)}
                                >
                                  <UserMinus size={12} /> 移除
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div className="dim" style={{ fontSize: 12.5 }}>该用户当前未加入任何角色。</div>
                  )}

                  {(detail?.availableRoles || []).length > 0 && (
                    <div className="stack" style={{ gap: 6 }}>
                      <div className="field-label">可快捷授予的角色</div>
                      <div className="row" style={{ gap: 6 }}>
                        {(detail?.availableRoles || [])
                          .filter(r => !(selectedUser.roles || []).includes(r))
                          .slice(0, 30)
                          .map(r => (
                            <button
                              key={r}
                              type="button"
                              className="btn btn-sm mono"
                              disabled={readOnly || busy}
                              onClick={() => setQuickRole(r)}
                            >
                              + {r}
                            </button>
                          ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {!loadingDetail && subTab === 'raw' && (
                <div className="stack" style={{ gap: 8 }}>
                  <div className="between">
                    <span className="dim" style={{ fontSize: 12 }}>数据库返回的原始授权语句</span>
                    <CopyButton text={(detail?.rawStatements || []).map(s => (s.endsWith(';') ? s : `${s};`)).join('\n')} />
                  </div>
                  <pre className="inspector-ddl" style={{ maxHeight: 380 }}>
                    {(detail?.rawStatements || []).map(s => (s.startsWith('--') || s.endsWith(';') ? s : `${s};`)).join('\n') || '-- 暂无授权语句'}
                  </pre>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Create User Modal */}
      {createOpen && activeSession && (
        <CreateUserModal
          session={activeSession}
          availableRoles={detail?.availableRoles || []}
          availableTablespaces={detail?.availableTablespaces || []}
          onClose={() => setCreateOpen(false)}
          onCreated={async newId => {
            setCreateOpen(false)
            onNotify(`用户 ${newId} 创建成功`)
            await refreshUsers(newId)
          }}
        />
      )}

      {/* Alter Password Modal */}
      {pwdModalOpen && activeSession && selectedUser && (
        <AlterPasswordModal
          session={activeSession}
          user={selectedUser}
          onClose={() => setPwdModalOpen(false)}
          onSaved={async () => {
            setPwdModalOpen(false)
            onNotify(`已更新 ${userDisplay(selectedUser)} 的密码`)
            await refreshUsers(selectedUser.id)
            await loadDetail(selectedUser)
          }}
        />
      )}

      {/* Alter Properties Modal */}
      {propsModalOpen && activeSession && selectedUser && (
        <AlterPropsModal
          session={activeSession}
          user={selectedUser}
          availableTablespaces={detail?.availableTablespaces || []}
          onClose={() => setPropsModalOpen(false)}
          onSaved={async () => {
            setPropsModalOpen(false)
            onNotify(`已更新 ${userDisplay(selectedUser)} 的属性`)
            await refreshUsers(selectedUser.id)
          }}
        />
      )}

      {/* Grant Privilege / Role Modal */}
      {grantModalOpen && activeSession && selectedUser && (
        <GrantModal
          session={activeSession}
          user={selectedUser}
          detail={detail}
          initial={grantModalInitial}
          onClose={() => { setGrantModalOpen(false); setGrantModalInitial(null) }}
          onGranted={async msg => {
            setGrantModalOpen(false)
            setGrantModalInitial(null)
            onNotify(msg || `已更新 ${userDisplay(selectedUser)} 的权限`)
            await loadDetail(selectedUser)
            await refreshUsers(selectedUser.id)
          }}
        />
      )}

      {/* Drop User Confirmation Modal */}
      {dropModalOpen && activeSession && selectedUser && (
        <Modal
          title={`删除账户 · ${userDisplay(selectedUser)}`}
          onClose={() => setDropModalOpen(false)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setDropModalOpen(false)}>取消</button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={busy}
                onClick={async () => {
                  setBusy(true)
                  setActionError('')
                  try {
                    await bridge.dropUser(activeSession.sessionId, {
                      name: selectedUser.name,
                      host: selectedUser.host,
                      cascade: dropCascade,
                    })
                    onNotify(`已删除账户 ${userDisplay(selectedUser)}`)
                    setDropModalOpen(false)
                    setSelectedId('')
                    setDetail(null)
                    await refreshUsers()
                  } catch (e: any) {
                    setActionError(e?.message || String(e))
                    setDropModalOpen(false)
                  } finally {
                    setBusy(false)
                  }
                }}
              >
                确认删除
              </button>
            </>
          }
        >
          <div className="stack" style={{ gap: 12 }}>
            {(selectedUser.system || isCurrentLogin) && (
              <Notice tone="red">
                {isCurrentLogin
                  ? '该账户是当前正在连接的登录账户，删除后可能导致连接失效或失去管理权限！'
                  : '该账户属于系统内置账户，删除可能影响数据库正常运行，请务必确认。'}
              </Notice>
            )}
            <div style={{ fontSize: 13 }}>确认永久删除账户 <code className="mono">{userDisplay(selectedUser)}</code>？此操作无法撤销。</div>
            {(activeSession.kind === 'dm' || activeSession.kind === 'xugu') && (
              <label className="checkbox-label">
                <input type="checkbox" checked={dropCascade} onChange={e => setDropCascade(e.target.checked)} />
                CASCADE 级联删除该用户拥有的模式及所有对象
              </label>
            )}
            <pre className="inspector-ddl">{dropPreview.map(s => `${s};`).join('\n')}</pre>
          </div>
        </Modal>
      )}

      {/* Revoke Confirmation Modal */}
      {revokeTarget && (
        <Modal
          title="确认回收权限"
          onClose={() => setRevokeTarget(null)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setRevokeTarget(null)}>取消</button>
              <button type="button" className="btn btn-danger" disabled={busy} onClick={confirmRevoke}>确认回收</button>
            </>
          }
        >
          <div className="stack" style={{ gap: 10 }}>
            <div style={{ fontSize: 13 }}>将对账户 <code className="mono">{selectedUser ? userDisplay(selectedUser) : ''}</code> 执行以下回收语句：</div>
            <pre className="inspector-ddl">{revokeTarget.sql};</pre>
          </div>
        </Modal>
      )}
    </div>
  )
}

function CreateUserModal({
  session,
  availableRoles,
  availableTablespaces,
  onClose,
  onCreated,
}: {
  session: LiveSessionInfo
  availableRoles: string[]
  availableTablespaces: string[]
  onClose: () => void
  onCreated: (newId: string) => void
}) {
  const kind = session.kind
  const [name, setName] = useState('')
  const [host, setHost] = useState('%')
  const [password, setPassword] = useState('')
  const [confirmPwd, setConfirmPwd] = useState('')
  const [authPlugin, setAuthPlugin] = useState('')
  const [defaultTs, setDefaultTs] = useState(availableTablespaces[0] || '')
  const [tempTs, setTempTs] = useState('')
  const [canLogin, setCanLogin] = useState(true)
  const [isSuper, setIsSuper] = useState(false)
  const [connLimit, setConnLimit] = useState('')
  const [validUntil, setValidUntil] = useState('')
  const [locked, setLocked] = useState(false)
  const [roles, setRoles] = useState<string[]>([])
  const [previewSql, setPreviewSql] = useState<string[]>([])
  const [err, setErr] = useState('')
  const [submitting, setSubmitting] = useState(false)

  function buildInput(): CreateUserInput {
    return {
      name: name.trim(),
      host: kind === 'mysql' ? host.trim() || '%' : undefined,
      password,
      authPlugin: kind === 'mysql' && authPlugin ? authPlugin : undefined,
      defaultTablespace: kind === 'dm' && defaultTs.trim() ? defaultTs.trim() : undefined,
      tempTablespace: kind === 'dm' && tempTs.trim() ? tempTs.trim() : undefined,
      canLogin: kind === 'kingbase' ? canLogin : undefined,
      isSuper: kind === 'kingbase' ? isSuper : undefined,
      connLimit: kind === 'kingbase' && connLimit.trim() !== '' ? Number(connLimit) : undefined,
      validUntil: kind === 'kingbase' && validUntil.trim() ? validUntil.trim() : undefined,
      locked: kind === 'kingbase' ? undefined : locked,
      roles,
    }
  }

  async function handlePreview() {
    setErr('')
    try {
      const res = await bridge.previewCreateUser(kind, buildInput())
      setPreviewSql(res.statements)
    } catch (e: any) {
      setErr(e?.message || String(e))
    }
  }

  async function handleSubmit() {
    setErr('')
    if (!name.trim()) { setErr('请输入用户名'); return }
    if (password !== confirmPwd) { setErr('两次输入的密码不一致'); return }
    if ((kind === 'dm' || kind === 'xugu') && !password) { setErr('请输入初始密码'); return }
    setSubmitting(true)
    try {
      await bridge.createUser(session.sessionId, buildInput())
      const id = kind === 'mysql' ? `${name.trim()}@${host.trim() || '%'}` : name.trim()
      onCreated(id)
    } catch (e: any) {
      setErr(e?.message || String(e))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      title={`新建用户 · ${DB_KIND_LABEL[kind]}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={handlePreview}><Eye size={13} /> 预览 SQL</button>
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button type="button" className="btn btn-primary" disabled={submitting} onClick={handleSubmit}>
            {submitting ? '创建中…' : '创建用户'}
          </button>
        </>
      }
    >
      <div className="stack" style={{ gap: 12 }}>
        {err && <Notice tone="red">{err}</Notice>}
        <div className="grid-2">
          <label className="field">
            <span className="field-label">用户名</span>
            <input autoFocus className="input-control mono" value={name} onChange={e => setName(e.target.value)} placeholder="app_user" />
          </label>
          {kind === 'mysql' && (
            <label className="field">
              <span className="field-label">允许主机 (Host)</span>
              <input className="input-control mono" value={host} onChange={e => setHost(e.target.value)} placeholder="%" />
            </label>
          )}
          {kind === 'mysql' && (
            <label className="field">
              <span className="field-label">认证插件</span>
              <select className="select-control mono" value={authPlugin} onChange={e => setAuthPlugin(e.target.value)}>
                <option value="">默认</option>
                <option value="caching_sha2_password">caching_sha2_password</option>
                <option value="mysql_native_password">mysql_native_password</option>
              </select>
            </label>
          )}
          {kind === 'dm' && (
            <label className="field">
              <span className="field-label">默认表空间</span>
              <input className="input-control mono" list="dm-ts-list" value={defaultTs} onChange={e => setDefaultTs(e.target.value)} placeholder="MAIN" />
              <datalist id="dm-ts-list">
                {availableTablespaces.map(t => <option key={t} value={t} />)}
              </datalist>
            </label>
          )}
          {kind === 'dm' && (
            <label className="field">
              <span className="field-label">临时表空间（可选）</span>
              <input className="input-control mono" list="dm-ts-list" value={tempTs} onChange={e => setTempTs(e.target.value)} placeholder="TEMP" />
            </label>
          )}
        </div>

        <div className="grid-2">
          <label className="field">
            <span className="field-label">密码{kind === 'kingbase' || kind === 'mysql' ? '（可留空）' : ''}</span>
            <input type="password" className="input-control mono" value={password} onChange={e => setPassword(e.target.value)} />
          </label>
          <label className="field">
            <span className="field-label">确认密码</span>
            <input type="password" className="input-control mono" value={confirmPwd} onChange={e => setConfirmPwd(e.target.value)} />
          </label>
        </div>

        {kind === 'kingbase' && (
          <div className="grid-2">
            <label className="field">
              <span className="field-label">连接数上限（留空不限）</span>
              <input type="number" className="input-control mono" value={connLimit} onChange={e => setConnLimit(e.target.value)} placeholder="-1" />
            </label>
            <label className="field">
              <span className="field-label">有效期（可选，如 2030-12-31）</span>
              <input className="input-control mono" value={validUntil} onChange={e => setValidUntil(e.target.value)} placeholder="2030-12-31" />
            </label>
          </div>
        )}

        <div className="row" style={{ gap: 16 }}>
          {kind === 'kingbase' ? (
            <>
              <label className="checkbox-label">
                <input type="checkbox" checked={canLogin} onChange={e => setCanLogin(e.target.checked)} /> 允许登录 (LOGIN)
              </label>
              <label className="checkbox-label">
                <input type="checkbox" checked={isSuper} onChange={e => setIsSuper(e.target.checked)} /> 超级用户 (SUPERUSER)
              </label>
            </>
          ) : (
            <label className="checkbox-label">
              <input type="checkbox" checked={locked} onChange={e => setLocked(e.target.checked)} /> 创建后立即锁定账户
            </label>
          )}
        </div>

        {availableRoles.length > 0 && (
          <div className="stack" style={{ gap: 6 }}>
            <span className="field-label">初始角色（可选）</span>
            <div className="row" style={{ gap: 10 }}>
              {availableRoles.slice(0, 16).map(r => (
                <label key={r} className="checkbox-label mono" style={{ fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={roles.includes(r)}
                    onChange={e => setRoles(prev => (e.target.checked ? [...prev, r] : prev.filter(x => x !== r)))}
                  />
                  {r}
                </label>
              ))}
            </div>
          </div>
        )}

        {previewSql.length > 0 && (
          <pre className="inspector-ddl">{previewSql.map(s => `${s};`).join('\n')}</pre>
        )}
      </div>
    </Modal>
  )
}

function AlterPasswordModal({
  session,
  user,
  onClose,
  onSaved,
}: {
  session: LiveSessionInfo
  user: DbUserSummary
  onClose: () => void
  onSaved: () => void
}) {
  const [newPassword, setNewPassword] = useState('')
  const [confirmPwd, setConfirmPwd] = useState('')
  const [expirePassword, setExpirePassword] = useState(false)
  const [previewSql, setPreviewSql] = useState<string[]>([])
  const [err, setErr] = useState('')
  const [submitting, setSubmitting] = useState(false)

  function buildInput(): AlterUserInput {
    return {
      name: user.name,
      host: user.host,
      newPassword,
      expirePassword: session.kind === 'mysql' ? expirePassword : undefined,
    }
  }

  async function handlePreview() {
    setErr('')
    if (!newPassword && !expirePassword) { setErr('请输入新密码或勾选强制过期'); return }
    try {
      const res = await bridge.previewAlterUser(session.kind, buildInput())
      setPreviewSql(res.statements)
    } catch (e: any) {
      setErr(e?.message || String(e))
    }
  }

  async function handleSubmit() {
    setErr('')
    if (!newPassword && !expirePassword) { setErr('请输入新密码'); return }
    if (newPassword !== confirmPwd) { setErr('两次输入的密码不一致'); return }
    setSubmitting(true)
    try {
      await bridge.alterUser(session.sessionId, buildInput())
      onSaved()
    } catch (e: any) {
      setErr(e?.message || String(e))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      title={`修改密码 · ${userDisplay(user)}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={handlePreview}><Eye size={13} /> 预览 SQL</button>
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button type="button" className="btn btn-primary" disabled={submitting} onClick={handleSubmit}>保存</button>
        </>
      }
    >
      <div className="stack" style={{ gap: 12 }}>
        {err && <Notice tone="red">{err}</Notice>}
        <label className="field">
          <span className="field-label">新密码</span>
          <input autoFocus type="password" className="input-control mono" value={newPassword} onChange={e => setNewPassword(e.target.value)} />
        </label>
        <label className="field">
          <span className="field-label">确认新密码</span>
          <input type="password" className="input-control mono" value={confirmPwd} onChange={e => setConfirmPwd(e.target.value)} />
        </label>
        {session.kind === 'mysql' && (
          <label className="checkbox-label">
            <input type="checkbox" checked={expirePassword} onChange={e => setExpirePassword(e.target.checked)} />
            标记密码已过期（下次登录需修改）
          </label>
        )}
        {previewSql.length > 0 && <pre className="inspector-ddl">{previewSql.map(s => `${s};`).join('\n')}</pre>}
      </div>
    </Modal>
  )
}

function AlterPropsModal({
  session,
  user,
  availableTablespaces,
  onClose,
  onSaved,
}: {
  session: LiveSessionInfo
  user: DbUserSummary
  availableTablespaces: string[]
  onClose: () => void
  onSaved: () => void
}) {
  const [canLogin, setCanLogin] = useState(user.canLogin !== false)
  const [isSuper, setIsSuper] = useState(!!user.isSuper)
  const [connLimit, setConnLimit] = useState(user.connLimit != null ? String(user.connLimit) : '')
  const [validUntil, setValidUntil] = useState(user.validUntil || '')
  const [defaultTs, setDefaultTs] = useState(user.defaultTablespace || '')
  const [previewSql, setPreviewSql] = useState<string[]>([])
  const [err, setErr] = useState('')
  const [submitting, setSubmitting] = useState(false)

  function buildInput(): AlterUserInput {
    if (session.kind === 'kingbase') {
      return {
        name: user.name,
        canLogin,
        isSuper,
        connLimit: connLimit.trim() === '' ? null : Number(connLimit),
        validUntil: validUntil.trim() || null,
      }
    }
    return {
      name: user.name,
      defaultTablespace: defaultTs.trim() || undefined,
    }
  }

  async function handlePreview() {
    setErr('')
    try {
      const res = await bridge.previewAlterUser(session.kind, buildInput())
      setPreviewSql(res.statements)
    } catch (e: any) {
      setErr(e?.message || String(e))
    }
  }

  async function handleSubmit() {
    setErr('')
    setSubmitting(true)
    try {
      await bridge.alterUser(session.sessionId, buildInput())
      onSaved()
    } catch (e: any) {
      setErr(e?.message || String(e))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      title={`编辑属性 · ${userDisplay(user)}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={handlePreview}><Eye size={13} /> 预览 SQL</button>
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button type="button" className="btn btn-primary" disabled={submitting} onClick={handleSubmit}>保存</button>
        </>
      }
    >
      <div className="stack" style={{ gap: 12 }}>
        {err && <Notice tone="red">{err}</Notice>}
        {session.kind === 'kingbase' && (
          <>
            <div className="row" style={{ gap: 16 }}>
              <label className="checkbox-label">
                <input type="checkbox" checked={canLogin} onChange={e => setCanLogin(e.target.checked)} /> 允许登录 (LOGIN)
              </label>
              <label className="checkbox-label">
                <input type="checkbox" checked={isSuper} onChange={e => setIsSuper(e.target.checked)} /> 超级用户 (SUPERUSER)
              </label>
            </div>
            <div className="grid-2">
              <label className="field">
                <span className="field-label">连接数上限（留空不限）</span>
                <input type="number" className="input-control mono" value={connLimit} onChange={e => setConnLimit(e.target.value)} />
              </label>
              <label className="field">
                <span className="field-label">有效期（留空永久）</span>
                <input className="input-control mono" value={validUntil} onChange={e => setValidUntil(e.target.value)} placeholder="2030-12-31" />
              </label>
            </div>
          </>
        )}
        {session.kind === 'dm' && (
          <label className="field">
            <span className="field-label">默认表空间</span>
            <input className="input-control mono" list="dm-alter-ts" value={defaultTs} onChange={e => setDefaultTs(e.target.value)} />
            <datalist id="dm-alter-ts">
              {availableTablespaces.map(t => <option key={t} value={t} />)}
            </datalist>
          </label>
        )}
        {previewSql.length > 0 && <pre className="inspector-ddl">{previewSql.map(s => `${s};`).join('\n')}</pre>}
      </div>
    </Modal>
  )
}

function GrantModal({
  session,
  user,
  detail,
  initial,
  onClose,
  onGranted,
}: {
  session: LiveSessionInfo
  user: DbUserSummary
  detail: DbUserDetail | null
  initial?: { scope: GrantScope; target?: string; targetSchema?: string; targetObject?: string } | null
  onClose: () => void
  onGranted: (msg?: string) => void
}) {
  const kind = session.kind
  const scopeOptions = SCOPE_OPTIONS_BY_KIND[kind]
  const defaultScope = initial?.scope && scopeOptions.includes(initial.scope) ? initial.scope : scopeOptions[0]
  const [scope, setScope] = useState<GrantScope>(defaultScope)
  const [catalogs, setCatalogs] = useState<string[]>([])
  const [schemas, setSchemas] = useState<string[]>([])
  const [tables, setTables] = useState<string[]>([])
  const [target, setTarget] = useState(initial?.target || '')
  const [targetSchema, setTargetSchema] = useState(initial?.targetSchema || '')
  const [targetTable, setTargetTable] = useState(initial?.targetObject || '')
  const [selectedPrivs, setSelectedPrivs] = useState<string[]>([])
  const [withGrantOption, setWithGrantOption] = useState(false)
  const [previewSql, setPreviewSql] = useState<string[]>([])
  const [err, setErr] = useState('')
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (session.levels.hasCatalog) {
      bridge.listCatalogs(session.sessionId).then(list => {
        setCatalogs(list)
        if (!target && scope === 'database') setTarget(initial?.target || session.activeDatabase || list[0] || '')
        if (!targetSchema && kind === 'mysql') setTargetSchema(initial?.targetSchema || session.activeDatabase || list[0] || '')
      }).catch(() => {})
    }
    if (session.levels.hasSchema) {
      bridge.listSchemas(session.sessionId, session.activeDatabase).then(list => {
        setSchemas(list)
        if (!target && scope === 'schema') setTarget(initial?.target || session.activeSchema || list[0] || '')
        if (!targetSchema && kind !== 'mysql') setTargetSchema(initial?.targetSchema || session.activeSchema || list[0] || '')
      }).catch(() => {})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.sessionId])

  useEffect(() => {
    setPreviewSql([])
    if (scope === 'database') setTarget(prev => prev && catalogs.includes(prev) ? prev : (initial?.scope === 'database' && initial.target) || session.activeDatabase || catalogs[0] || '')
    else if (scope === 'schema') setTarget(prev => prev && schemas.includes(prev) ? prev : (initial?.scope === 'schema' && initial.target) || session.activeSchema || schemas[0] || '')
    else if (scope === 'role') setTarget('')
    else setTarget('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope])

  useEffect(() => {
    if (scope !== 'table' || !targetSchema) return
    bridge
      .listObjects(session.sessionId, {
        catalog: kind === 'mysql' ? targetSchema : session.activeDatabase,
        schema: kind === 'mysql' ? undefined : targetSchema,
        type: 'table',
      })
      .then(objs => {
        const names = objs.map(o => o.name)
        setTables(names)
        if (!targetTable && names[0]) setTargetTable(names[0])
      })
      .catch(() => setTables([]))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, targetSchema, session.sessionId])

  const privOptions = useMemo(() => {
    if (scope === 'role') return detail?.availableRoles || []
    return detail?.availablePrivileges?.[scope] || []
  }, [scope, detail])

  // Compute the user's existing grants matching the active (scope, target).
  const existingState = useMemo(() => {
    const grants = detail?.grants || []
    const norm = (s: string) => s.trim().toLowerCase()
    const matched = grants.filter(g => {
      if (g.scope !== scope) return false
      if (scope === 'global' || scope === 'role') return true
      if (scope === 'database' || scope === 'schema') return !!target.trim() && norm(g.target) === norm(target)
      if (scope === 'table') {
        const full = targetSchema.trim() ? `${targetSchema.trim()}.${targetTable.trim()}` : targetTable.trim()
        return !!targetTable.trim() && (norm(g.target) === norm(full) || norm(g.target) === norm(targetTable))
      }
      return false
    })
    const optMap = new Map(privOptions.map(p => [p.toUpperCase(), p]))
    const matchedRaw = new Set<string>()
    let hasGrantOpt = false
    for (const g of matched) {
      if (g.withGrantOption) hasGrantOpt = true
      for (const p of g.privileges) {
        const up = p.trim().toUpperCase()
        if (up === 'USAGE') continue
        matchedRaw.add(scope === 'role' ? p.trim() : up)
      }
    }
    const preselected: string[] = []
    const hiddenExisting: string[] = []
    if (scope === 'role') {
      for (const r of matchedRaw) {
        const found = privOptions.find(opt => opt.toLowerCase() === r.toLowerCase())
        if (found) preselected.push(found)
        else hiddenExisting.push(r)
      }
    } else {
      for (const p of matchedRaw) {
        const found = optMap.get(p)
        if (found) preselected.push(found)
        else hiddenExisting.push(p)
      }
    }
    const hasGlobalInheritance =
      scope !== 'global' &&
      scope !== 'role' &&
      preselected.length === 0 &&
      hiddenExisting.length === 0 &&
      grants.some(g => g.scope === 'global' && g.privileges.some(p => p.toUpperCase() !== 'USAGE'))
    return { preselected, hiddenExisting, hasGrantOpt, hasGlobalInheritance }
  }, [detail, scope, target, targetSchema, targetTable, privOptions])

  // Auto-sync checkboxes whenever the active (scope, target) changes
  useEffect(() => {
    setSelectedPrivs(existingState.preselected)
    setWithGrantOption(existingState.hasGrantOpt)
    setPreviewSql([])
  }, [scope, target, targetSchema, targetTable, existingState.preselected, existingState.hasGrantOpt])

  const diff = useMemo(() => {
    const existingSet = new Set(existingState.preselected)
    const selectedSet = new Set(selectedPrivs)
    const toGrant = selectedPrivs.filter(p => !existingSet.has(p))
    const toRevoke = existingState.preselected.filter(p => !selectedSet.has(p))
    const grantOptTurnedOn =
      scope !== 'role' && !existingState.hasGrantOpt && withGrantOption && selectedPrivs.length > 0 && toGrant.length === 0
    return { toGrant, toRevoke, grantOptTurnedOn }
  }, [existingState, selectedPrivs, withGrantOption, scope])

  function buildInputs(): GrantRevokeInput[] {
    const base = {
      userName: user.name,
      userHost: user.host,
      scope,
      target: scope === 'table' || scope === 'global' || scope === 'role' ? undefined : target.trim(),
      targetSchema: scope === 'table' ? targetSchema.trim() : undefined,
      targetObject: scope === 'table' ? targetTable.trim() : undefined,
    }
    // Free-text custom role grant
    if (scope === 'role' && target.trim() && !existingState.preselected.some(r => r.toLowerCase() === target.trim().toLowerCase())) {
      const inputs: GrantRevokeInput[] = []
      if (diff.toRevoke.length) inputs.push({ ...base, action: 'revoke', privileges: diff.toRevoke })
      const grantList = [...new Set([...diff.toGrant, target.trim()])]
      inputs.push({ ...base, action: 'grant', privileges: grantList, withGrantOption })
      return inputs
    }
    const inputs: GrantRevokeInput[] = []
    if (diff.toGrant.length) inputs.push({ ...base, action: 'grant', privileges: diff.toGrant, withGrantOption })
    else if (diff.grantOptTurnedOn) inputs.push({ ...base, action: 'grant', privileges: selectedPrivs, withGrantOption: true })
    if (diff.toRevoke.length) inputs.push({ ...base, action: 'revoke', privileges: diff.toRevoke })
    return inputs
  }

  async function handlePreview() {
    setErr('')
    const inputs = buildInputs()
    if (!inputs.length) {
      setPreviewSql(['-- 当前权限与数据库已有授权一致，无变更'])
      return
    }
    try {
      const all: string[] = []
      for (const inp of inputs) {
        const res = await bridge.previewGrantRevoke(kind, inp)
        all.push(...res.statements)
      }
      setPreviewSql(all)
    } catch (e: any) {
      setErr(e?.message || String(e))
    }
  }

  async function handleSubmit() {
    setErr('')
    const inputs = buildInputs()
    if (!inputs.length) {
      onGranted('权限未发生变化')
      return
    }
    setSubmitting(true)
    try {
      for (const inp of inputs) await bridge.grantRevoke(session.sessionId, inp)
      const parts: string[] = []
      if (diff.toGrant.length || diff.grantOptTurnedOn) parts.push(`授予 ${diff.toGrant.length || selectedPrivs.length} 项`)
      if (diff.toRevoke.length) parts.push(`回收 ${diff.toRevoke.length} 项`)
      onGranted(`已更新 ${userDisplay(user)} 的权限（${parts.join('，') || '已完成'}）`)
    } catch (e: any) {
      setErr(e?.message || String(e))
    } finally {
      setSubmitting(false)
    }
  }

  const hasExisting = existingState.preselected.length > 0 || existingState.hiddenExisting.length > 0
  const hasChanges = diff.toGrant.length > 0 || diff.toRevoke.length > 0 || diff.grantOptTurnedOn || (scope === 'role' && !!target.trim())

  return (
    <Modal
      wide
      title={`授予 / 编辑权限与角色 · ${userDisplay(user)}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={handlePreview}><Eye size={13} /> 预览 SQL</button>
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button type="button" className="btn btn-primary" disabled={submitting || !hasChanges} onClick={handleSubmit}>
            {submitting ? '执行中…' : hasExisting ? '保存变更' : '确认授予'}
          </button>
        </>
      }
    >
      <div className="stack" style={{ gap: 12 }}>
        {err && <Notice tone="red">{err}</Notice>}
        <div className="grid-2">
          <label className="field">
            <span className="field-label">授权范围</span>
            <select className="select-control" value={scope} onChange={e => setScope(e.target.value as GrantScope)}>
              {scopeOptions.map(s => <option key={s} value={s}>{SCOPE_LABEL[s]}</option>)}
            </select>
          </label>

          {scope === 'database' && (
            <label className="field">
              <span className="field-label">目标数据库</span>
              <input className="input-control mono" list="grant-db-list" value={target} onChange={e => setTarget(e.target.value)} />
              <datalist id="grant-db-list">{catalogs.map(c => <option key={c} value={c} />)}</datalist>
            </label>
          )}
          {scope === 'schema' && (
            <label className="field">
              <span className="field-label">目标模式</span>
              <input className="input-control mono" list="grant-sch-list" value={target} onChange={e => setTarget(e.target.value)} />
              <datalist id="grant-sch-list">{schemas.map(s => <option key={s} value={s} />)}</datalist>
            </label>
          )}
          {scope === 'role' && (
            <label className="field">
              <span className="field-label">自定义角色名（可选）</span>
              <input className="input-control mono" value={target} onChange={e => setTarget(e.target.value)} placeholder="如 app_readonly" />
            </label>
          )}
          {scope === 'global' && (
            <div className="field">
              <span className="field-label">目标对象</span>
              <div className="dim mono" style={{ padding: '7px 0' }}>{kind === 'mysql' ? '*.*（全局）' : '系统级权限'}</div>
            </div>
          )}
        </div>

        {scope === 'table' && (
          <div className="grid-2">
            <label className="field">
              <span className="field-label">{kind === 'mysql' ? '数据库' : '模式'}</span>
              <input className="input-control mono" list="grant-tbl-ns" value={targetSchema} onChange={e => setTargetSchema(e.target.value)} />
              <datalist id="grant-tbl-ns">{(kind === 'mysql' ? catalogs : schemas).map(x => <option key={x} value={x} />)}</datalist>
            </label>
            <label className="field">
              <span className="field-label">表名</span>
              <input className="input-control mono" list="grant-tbl-list" value={targetTable} onChange={e => setTargetTable(e.target.value)} />
              <datalist id="grant-tbl-list">{tables.map(t => <option key={t} value={t} />)}</datalist>
            </label>
          </div>
        )}

        {existingState.hasGlobalInheritance && (
          <Notice tone="blue">
            当前目标暂无显式授权，但该用户在 <strong>全局 *.*</strong> 已拥有权限（切到「全局」可查看/编辑已勾选的全局权限）。
          </Notice>
        )}
        {existingState.hiddenExisting.length > 0 && (
          <Notice tone="amber">
            检测到未列出的扩展/动态权限（保存时不会自动回收）：<code className="mono">{existingState.hiddenExisting.join(', ')}</code>
          </Notice>
        )}

        <div className="stack" style={{ gap: 8 }}>
          <div className="between">
            <span className="field-label">
              {scope === 'role' ? '选择角色' : '选择权限'}
              {privOptions.length > 0 && (
                <span className="dim mono" style={{ marginLeft: 8, fontWeight: 400 }}>
                  已选 {selectedPrivs.length}/{privOptions.length}
                  {existingState.preselected.length > 0 && ` · 已有 ${existingState.preselected.length}`}
                  {diff.toGrant.length > 0 && <span className="green"> · +{diff.toGrant.length} 待授</span>}
                  {diff.toRevoke.length > 0 && <span className="red"> · -{diff.toRevoke.length} 待收</span>}
                </span>
              )}
            </span>
            {privOptions.length > 0 && (
              <div className="row" style={{ gap: 6 }}>
                <button type="button" className="btn btn-sm" onClick={() => setSelectedPrivs(privOptions)}>全选</button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setSelectedPrivs(prev => privOptions.filter(p => !prev.includes(p)))}
                >
                  反选
                </button>
                <button type="button" className="btn btn-sm" onClick={() => setSelectedPrivs([])}>清空</button>
              </div>
            )}
          </div>
          {privOptions.length > 0 ? (
            <div className="grid-3" style={{ maxHeight: 280, overflowY: 'auto', padding: 2 }}>
              {privOptions.map(p => {
                const checked = selectedPrivs.includes(p)
                const isExisting = existingState.preselected.includes(p)
                return (
                  <label key={p} className="checkbox-label mono" style={{ fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={e => setSelectedPrivs(prev => (e.target.checked ? [...prev, p] : prev.filter(x => x !== p)))}
                    />
                    <span className={checked && !isExisting ? 'green' : !checked && isExisting ? 'red' : undefined}>{p}</span>
                  </label>
                )
              })}
            </div>
          ) : (
            <div className="dim" style={{ fontSize: 12 }}>暂无预设角色，请在上方“自定义角色名”中输入。</div>
          )}
        </div>

        {(scope !== 'role' || kind === 'dm' || kind === 'xugu') && (
          <label className="checkbox-label">
            <input type="checkbox" checked={withGrantOption} onChange={e => setWithGrantOption(e.target.checked)} />
            {kind === 'dm' || kind === 'xugu' ? (scope === 'role' || scope === 'global' ? 'WITH ADMIN OPTION（允许转授）' : 'WITH GRANT OPTION（允许转授）') : 'WITH GRANT OPTION（允许转授）'}
          </label>
        )}

        {previewSql.length > 0 && <pre className="inspector-ddl">{previewSql.map(s => (s.startsWith('--') || s.endsWith(';') ? s : `${s};`)).join('\n')}</pre>}
      </div>
    </Modal>
  )
}
