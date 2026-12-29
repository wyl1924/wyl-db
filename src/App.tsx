import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeftRight,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Database,
  DatabaseBackup,
  FileCode2,
  FolderOpen,
  GitCompare,
  History,
  Minus,
  PanelLeft,
  PanelRight,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Square,
  Star,
  Table2,
  Trash2,
  Users,
  X,
} from 'lucide-react'
import { dbKindShort } from './core/sqlTools.ts'
import {
  DB_KIND_LABEL,
  OBJECT_TYPE_LABEL,
  type ConnectionGroup,
  type DbKind,
  type ObjectSummary,
  type ObjectType,
  type TableMeta,
} from './core/types.ts'
import { bridge, isDesktop, type AppStoreState, type LiveSessionInfo, type StoredConnection } from './platform/bridge.ts'
import { ConnectionModal } from './components/ConnectionModal.tsx'
import { Dot, Notice, Tag } from './components/UiPrimitives.tsx'
import { QueryView } from './views/QueryView.tsx'
import { DataView } from './views/DataView.tsx'
import { TableDesignerView } from './views/TableDesignerView.tsx'
import { RoutineView } from './views/RoutineView.tsx'
import { CompareView } from './views/CompareView.tsx'
import { MigrateView } from './views/MigrateView.tsx'
import { ToolsView } from './views/ToolsView.tsx'
import { HistoryView, SettingsView } from './views/HistorySettingsView.tsx'
import { UsersView } from './views/UsersView.tsx'

type NavKey = 'connections' | 'query' | 'users' | 'compare' | 'migrate' | 'backup' | 'history' | 'settings'

type WorkTab =
  | { tabId: string; kind: 'query'; title: string; profileId: string; sql: string; inTx?: boolean }
  | { tabId: string; kind: 'data'; title: string; profileId: string; schema?: string; table: string }
  | { tabId: string; kind: 'design'; title: string; profileId: string; schema?: string; table?: string }
  | { tabId: string; kind: 'routine'; title: string; profileId: string; schema?: string; name: string; objectType: ObjectType }
  | { tabId: string; kind: 'users'; title: string; profileId?: string; openSeq?: number }
  | { tabId: string; kind: 'compare'; title: string }
  | { tabId: string; kind: 'migrate'; title: string }
  | { tabId: string; kind: 'backup'; title: string; initialTab: 'data-compare' | 'backup' }
  | { tabId: string; kind: 'history'; title: string }
  | { tabId: string; kind: 'settings'; title: string }

type CtxMenuState = {
  x: number
  y: number
  items: Array<{ label: string; danger?: boolean; sep?: boolean; onClick?: () => void }>
}

const DEFAULT_OBJECT_TYPES: Record<DbKind, ObjectType[]> = {
  mysql: ['table', 'view', 'function', 'procedure', 'trigger'],
  dm: ['table', 'view', 'function', 'procedure', 'trigger', 'sequence'],
  kingbase: ['table', 'view', 'function', 'procedure', 'trigger', 'sequence'],
  xugu: ['table', 'view', 'function', 'procedure', 'trigger', 'sequence'],
}

export function App() {
  const [store, setStore] = useState<AppStoreState | null>(null)
  const [sessions, setSessions] = useState<Record<string, LiveSessionInfo>>({})
  const [connectingIds, setConnectingIds] = useState<Record<string, boolean>>({})
  const [activeNav, setActiveNav] = useState<NavKey>('connections')
  const [tabs, setTabs] = useState<WorkTab[]>([])
  const [activeTabId, setActiveTabId] = useState<string>('home')
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [inspectorOpen, setInspectorOpen] = useState(true)
  const [sidebarSearch, setSidebarSearch] = useState('')
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})

  // Lazy-loading tree state
  const [expandedNodes, setExpandedNodes] = useState<Record<string, boolean>>({})
  const [catalogCache, setCatalogCache] = useState<Record<string, string[]>>({})
  const [schemaCache, setSchemaCache] = useState<Record<string, string[]>>({})
  const [objectCache, setObjectCache] = useState<Record<string, ObjectSummary[]>>({})

  // Right inspector state
  const [selectedObj, setSelectedObj] = useState<{
    profileId: string
    schema?: string
    name: string
    type: ObjectType
  } | null>(null)
  const [inspectorMeta, setInspectorMeta] = useState<TableMeta | null>(null)
  const [inspectorDdl, setInspectorDdl] = useState<string>('')

  // Modals & transient feedback
  const [connModal, setConnModal] = useState<{ open: boolean; initial?: StoredConnection | null; initialError?: string; groupId?: string }>({ open: false })
  const [promptPwdModal, setPromptPwdModal] = useState<{ profile: StoredConnection; resolve: (val: string | null) => void } | null>(null)
  const [pwdDraft, setPwdDraft] = useState('')
  const [createNsModal, setCreateNsModal] = useState<{ profileId: string; level: 'catalog' | 'schema' } | null>(null)
  const [nsName, setNsName] = useState('')
  const [nsCharset, setNsCharset] = useState('utf8mb4')
  const [ctxMenu, setCtxMenu] = useState<CtxMenuState | null>(null)
  const [toast, setToast] = useState<string>('')
  const [jobText, setJobText] = useState<string>('')
  const [platform, setPlatform] = useState<string>('darwin')
  const toastTimer = useRef<number | null>(null)

  function notify(msg: string) {
    setToast(msg)
    if (toastTimer.current) window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(''), 3200)
  }

  async function refreshStore() {
    if (!isDesktop()) return
    const s = await bridge.loadStore()
    setStore(s)
    const map: Record<string, LiveSessionInfo> = {}
    for (const ls of s.liveSessions || []) map[ls.profileId] = ls
    setSessions(prev => ({ ...prev, ...map }))
    document.body.classList.toggle('light', s.preferences.theme === 'light')
    document.body.classList.toggle('high-contrast', !!s.preferences.highContrast)
  }

  useEffect(() => {
    setPlatform(bridge.platform())
    refreshStore()
    const off = bridge.onEvent(evt => {
      if (evt?.type === 'session-error') notify(`会话异常：${evt.message}`)
      else if (evt?.type === 'diff-progress' || evt?.type === 'transfer-progress' || evt?.type === 'backup-progress' || evt?.type === 'migrate-progress') {
        setJobText(evt.message || '')
      }
    })
    const closeCtx = () => setCtxMenu(null)
    window.addEventListener('click', closeCtx)
    return () => {
      off()
      window.removeEventListener('click', closeCtx)
    }
  }, [])

  // Keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        setConnModal({ open: true })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  function askPassword(profile: StoredConnection): Promise<string | null> {
    return new Promise(resolve => {
      setPwdDraft('')
      setPromptPwdModal({ profile, resolve })
    })
  }

  async function connectProfile(profile: StoredConnection): Promise<LiveSessionInfo | null> {
    if (sessions[profile.id]) return sessions[profile.id]
    setConnectingIds(p => ({ ...p, [profile.id]: true }))
    try {
      let pwd: string | undefined = undefined
      if (!profile.rememberPassword || !profile.hasStoredPassword) {
        const entered = await askPassword(profile)
        if (entered === null) return null
        pwd = entered
      }
      const info = await bridge.openSession({ profileId: profile.id, password: pwd })
      setSessions(prev => ({ ...prev, [profile.id]: info }))
      // Pre-load first level of object tree
      if (info.levels.hasCatalog) {
        const cats = await bridge.listCatalogs(info.sessionId).catch(() => [])
        setCatalogCache(prev => ({ ...prev, [profile.id]: cats }))
      } else {
        const schs = await bridge.listSchemas(info.sessionId).catch(() => [])
        setSchemaCache(prev => ({ ...prev, [profile.id]: schs }))
      }
      setExpandedNodes(prev => ({ ...prev, [`conn:${profile.id}`]: true }))
      notify(`已连接 ${profile.name} (${info.info.version})`)
      return info
    } catch (e: any) {
      const msg = e?.message || String(e)
      notify(`连接失败：${msg}`)
      if (msg.includes('PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED')) {
        setConnModal({ open: true, initial: profile, initialError: msg })
      }
      return null
    } finally {
      setConnectingIds(p => ({ ...p, [profile.id]: false }))
    }
  }

  async function disconnectProfile(profileId: string) {
    const s = sessions[profileId]
    if (s) await bridge.closeSession(s.sessionId).catch(() => {})
    setSessions(prev => {
      const next = { ...prev }
      delete next[profileId]
      return next
    })
    notify('连接已断开')
  }

  async function toggleNode(key: string, loader?: () => Promise<void>) {
    const nextOpen = !expandedNodes[key]
    setExpandedNodes(prev => ({ ...prev, [key]: nextOpen }))
    if (nextOpen && loader) await loader()
  }

  async function loadObjects(profileId: string, catalog: string | undefined, schema: string | undefined, type: ObjectType, force = false) {
    const s = sessions[profileId]
    if (!s) return
    const cacheKey = `${profileId}|${catalog || ''}|${schema || ''}|${type}`
    if (!force && objectCache[cacheKey]) return
    try {
      const list = await bridge.listObjects(s.sessionId, { catalog, schema, type })
      setObjectCache(prev => ({ ...prev, [cacheKey]: list }))
    } catch (e: any) {
      notify(`读取${OBJECT_TYPE_LABEL[type]}失败：${e?.message || String(e)}`)
    }
  }

  async function inspectObject(profileId: string, schema: string | undefined, name: string, type: ObjectType) {
    setSelectedObj({ profileId, schema, name, type })
    setInspectorMeta(null)
    setInspectorDdl('')
    const s = sessions[profileId]
    if (!s) return
    setInspectorOpen(true)
    if (type === 'table') {
      bridge.readTable(s.sessionId, { catalog: schema, schema, name }).then(setInspectorMeta).catch(() => {})
    }
    bridge.objectDdl(s.sessionId, { catalog: schema, schema, name, type }).then(setInspectorDdl).catch(() => {})
  }

  function openQueryTab(profile: StoredConnection, initialSql = '') {
    const id = `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const tab: WorkTab = { tabId: id, kind: 'query', title: `查询-${profile.name}`, profileId: profile.id, sql: initialSql }
    setTabs(p => [...p, tab])
    setActiveTabId(id)
    setActiveNav('query')
  }

  function openDataTab(profile: StoredConnection, schema: string | undefined, table: string) {
    const existing = tabs.find(t => t.kind === 'data' && t.profileId === profile.id && t.schema === schema && t.table === table)
    if (existing) {
      setActiveTabId(existing.tabId)
      return
    }
    const id = `d-${Date.now()}`
    setTabs(p => [...p, { tabId: id, kind: 'data', title: `数据 ${table}`, profileId: profile.id, schema, table }])
    setActiveTabId(id)
  }

  function openDesignTab(profile: StoredConnection, schema: string | undefined, table?: string) {
    const existing = table ? tabs.find(t => t.kind === 'design' && t.profileId === profile.id && t.schema === schema && t.table === table) : null
    if (existing) {
      setActiveTabId(existing.tabId)
      return
    }
    const id = `td-${Date.now()}`
    setTabs(p => [...p, { tabId: id, kind: 'design', title: table ? `设计 ${table}` : '新建表', profileId: profile.id, schema, table }])
    setActiveTabId(id)
  }

  function openRoutineTab(profile: StoredConnection, schema: string | undefined, name: string, objectType: ObjectType) {
    const id = `r-${Date.now()}`
    setTabs(p => [...p, { tabId: id, kind: 'routine', title: `${OBJECT_TYPE_LABEL[objectType]} ${name}`, profileId: profile.id, schema, name, objectType }])
    setActiveTabId(id)
  }

  function openUsersTab(profile?: StoredConnection) {
    setActiveNav('users')
    const existing = tabs.find(t => t.kind === 'users')
    if (existing) {
      if (profile) {
        setTabs(p =>
          p.map(x =>
            x.tabId === existing.tabId && x.kind === 'users'
              ? { ...x, profileId: profile.id, openSeq: (x.openSeq || 0) + 1 }
              : x,
          ),
        )
      }
      setActiveTabId(existing.tabId)
      return
    }
    const tab: WorkTab = { tabId: 'users', kind: 'users', title: '用户管理', profileId: profile?.id, openSeq: 1 }
    setTabs(p => [...p, tab])
    setActiveTabId('users')
  }

  function openSingletonTab(kind: 'compare' | 'migrate' | 'backup' | 'history' | 'settings', initialTab?: 'data-compare' | 'backup') {
    setActiveNav(kind)
    const existing = tabs.find(t => t.kind === kind)
    if (existing) {
      setActiveTabId(existing.tabId)
      return
    }
    const titles = { compare: '结构比较', migrate: '数据迁移', backup: '数据比较与备份', history: '历史与片段', settings: '偏好设置' }
    const tab: WorkTab =
      kind === 'backup'
        ? { tabId: kind, kind, title: titles[kind], initialTab: initialTab || 'data-compare' }
        : { tabId: kind, kind, title: titles[kind] }
    setTabs(p => [...p, tab])
    setActiveTabId(kind)
  }

  function closeTab(tab: WorkTab) {
    if (tab.kind === 'query' && tab.inTx) {
      const ok = window.confirm('该查询标签存在未提交事务，关闭后修改可能丢失。确认关闭吗？')
      if (!ok) return
    }
    setTabs(prev => {
      const next = prev.filter(x => x.tabId !== tab.tabId)
      if (activeTabId === tab.tabId) {
        setActiveTabId(next[next.length - 1]?.tabId || 'home')
      }
      return next
    })
  }

  function showMenu(e: React.MouseEvent, items: CtxMenuState['items']) {
    e.preventDefault()
    e.stopPropagation()
    setCtxMenu({ x: Math.min(e.clientX, window.innerWidth - 190), y: Math.min(e.clientY, window.innerHeight - 240), items })
  }

  const activeTab = tabs.find(t => t.tabId === activeTabId) || null
  const activeProfile = activeTab && 'profileId' in activeTab ? store?.connections.find(c => c.id === activeTab.profileId) : undefined
  const activeSession = activeProfile ? sessions[activeProfile.id] : undefined

  const filteredConnections = useMemo(() => {
    const list = store?.connections || []
    const q = sidebarSearch.trim().toLowerCase()
    if (!q) return list
    return list.filter(c => c.name.toLowerCase().includes(q) || c.host.toLowerCase().includes(q) || c.kind.includes(q))
  }, [store?.connections, sidebarSearch])

  const inspectedProfile = selectedObj ? store?.connections.find(c => c.id === selectedObj.profileId) : undefined
  const inspectedSession = selectedObj ? sessions[selectedObj.profileId] : undefined

  if (!isDesktop()) {
    return (
      <div className="empty-center" style={{ height: '100vh', background: 'var(--bg)' }}>
        <h2>WYL DB</h2>
        <Notice tone="amber">当前页面需要在 Electron 桌面客户端中运行以访问 MySQL、达梦 DM8 与人大金仓数据库驱动。</Notice>
      </div>
    )
  }

  return (
    <div className={`app-window ${platform === 'darwin' ? 'is-mac' : ''} ${!sidebarOpen ? 'sidebar-collapsed' : ''}`}>
      {/* TOP BAR matching WYL Ops */}
      <header className="top-bar">
        <div className="title-brand-area">
          <div className="brand-mark">
            <div className="bear-avatar">
              <img src="./bear.png" alt="WYL DB" />
            </div>
            <span>WYL DB</span>
          </div>
        </div>

        <div className="tab-strip" role="tablist">
          <div
            role="tab"
            tabIndex={0}
            aria-selected={activeTabId === 'home'}
            className={`tab-item ${activeTabId === 'home' ? 'active' : ''}`}
            onClick={() => { setActiveTabId('home'); setActiveNav('connections') }}
          >
            <Database size={14} />
            <span className="tab-item-title">连接总览</span>
          </div>

          {tabs.map(t => (
            <div
              key={t.tabId}
              role="tab"
              tabIndex={0}
              aria-selected={activeTabId === t.tabId}
              className={`tab-item ${activeTabId === t.tabId ? 'active' : ''}`}
              onClick={() => setActiveTabId(t.tabId)}
            >
              {t.kind === 'query' && <Dot tone={sessions[t.profileId] ? 'green' : 'gray'} />}
              {t.kind === 'data' && <Table2 size={13} />}
              {t.kind === 'design' && <Code2 size={13} />}
              {t.kind === 'routine' && <FileCode2 size={13} />}
              {t.kind === 'users' && <Users size={13} />}
              {t.kind === 'compare' && <GitCompare size={13} />}
              {t.kind === 'migrate' && <ArrowLeftRight size={13} />}
              {t.kind === 'backup' && <DatabaseBackup size={13} />}
              {t.kind === 'history' && <History size={13} />}
              {t.kind === 'settings' && <Settings size={13} />}
              <span className="tab-item-title">{t.title}{t.kind === 'query' && t.inTx ? ' *' : ''}</span>
              <button type="button" className="tab-close-btn" onClick={e => { e.stopPropagation(); closeTab(t) }}>
                <X size={12} />
              </button>
            </div>
          ))}

          <button type="button" className="tab-add-btn" title="新建连接 (⌘/Ctrl+N)" onClick={() => setConnModal({ open: true })}>
            <Plus size={15} />
          </button>
        </div>

        <div className="window-tools">
          <button type="button" className={`icon-btn ${sidebarOpen ? 'active' : ''}`} title="展开/收起连接树" onClick={() => setSidebarOpen(v => !v)}>
            <PanelLeft size={15} />
          </button>
          <button type="button" className={`icon-btn ${inspectorOpen ? 'active' : ''}`} title="展开/收起对象信息面板" onClick={() => setInspectorOpen(v => !v)}>
            <PanelRight size={15} />
          </button>
          {platform === 'win32' && (
            <div className="win-controls">
              <button type="button" className="icon-btn" onClick={() => bridge.windowAction('minimize')}><Minus size={14} /></button>
              <button type="button" className="icon-btn" onClick={() => bridge.windowAction('maximize')}><Square size={11} /></button>
              <button type="button" className="icon-btn" onClick={() => bridge.windowAction('close')}><X size={14} /></button>
            </div>
          )}
        </div>
      </header>

      <div className="workspace-body">
        {/* LEFT ACTIVITY RAIL matching WYL Ops */}
        <nav className="activity-rail" aria-label="主功能导航">
          {([
            ['connections', '连接', Database, () => { setActiveNav('connections'); setActiveTabId('home') }],
            ['query', '查询', Code2, () => {
              const first = Object.keys(sessions)[0]
              const p = store?.connections.find(c => c.id === first) || store?.connections[0]
              if (p) openQueryTab(p)
              else setConnModal({ open: true })
            }],
            ['users', '用户', Users, () => openUsersTab()],
            ['compare', '比较', GitCompare, () => openSingletonTab('compare')],
            ['migrate', '迁移', ArrowLeftRight, () => openSingletonTab('migrate')],
            ['backup', '备份', DatabaseBackup, () => openSingletonTab('backup', 'backup')],
            ['history', '历史', History, () => openSingletonTab('history')],
          ] as const).map(([key, label, Icon, handler]) => (
            <button key={key} type="button" className={`rail-btn ${activeNav === key ? 'active' : ''}`} title={label} onClick={handler}>
              <Icon size={19} />
              <span>{label}</span>
            </button>
          ))}
          <div className="rail-bottom">
            <button type="button" className={`rail-btn ${activeNav === 'settings' ? 'active' : ''}`} title="设置" onClick={() => openSingletonTab('settings')}>
              <Settings size={19} />
              <span>设置</span>
            </button>
          </div>
        </nav>

        {/* SIDEBAR CONNECTION + LAZY OBJECT TREE */}
        {sidebarOpen && (
          <aside className="sidebar-explorer" aria-label="连接与对象树">
            <div className="side-head">
              <strong style={{ fontSize: 13 }}>数据库连接</strong>
              <button type="button" className="icon-btn" style={{ width: 26, height: 26 }} title="新建连接" onClick={() => setConnModal({ open: true })}>
                <Plus size={16} />
              </button>
            </div>

            <div className="search-box">
              <Search size={13} />
              <input value={sidebarSearch} onChange={e => setSidebarSearch(e.target.value)} placeholder="搜索连接与地址" />
            </div>

            <div className="sidebar-section-scroll">
              {(store?.groups || []).map((grp: ConnectionGroup) => {
                const conns = filteredConnections.filter(c => c.groupId === grp.id)
                const collapsed = !!collapsedGroups[grp.id]
                return (
                  <div className="tree-group" key={grp.id}>
                    <button type="button" className="tree-header" onClick={() => setCollapsedGroups(p => ({ ...p, [grp.id]: !p[grp.id] }))}>
                      {collapsed ? <ChevronRight size={13} className="dim" /> : <ChevronDown size={13} className="dim" />}
                      <FolderOpen size={14} className={grp.envKind === 'prod' ? 'amber' : 'dim'} />
                      <span>{grp.name}</span>
                      <span className="tree-count">{conns.length}</span>
                    </button>

                    {!collapsed && conns.map(c => {
                      const sess = sessions[c.id]
                      const isExpanded = !!expandedNodes[`conn:${c.id}`]
                      const isFav = !!store?.favorites?.includes(c.id)
                      return (
                        <div key={c.id}>
                          <div
                            className={`obj-tree-node ${activeProfile?.id === c.id ? 'selected' : ''}`}
                            style={{ paddingLeft: 10 }}
                            onClick={async () => {
                              if (!sess) await connectProfile(c)
                              else toggleNode(`conn:${c.id}`)
                            }}
                            onContextMenu={e =>
                              showMenu(e, [
                                sess
                                  ? { label: '断开连接', onClick: () => disconnectProfile(c.id) }
                                  : { label: '连接', onClick: () => connectProfile(c) },
                                { label: '新建查询', onClick: async () => { const s = sess || (await connectProfile(c)); if (s) openQueryTab(c) } },
                                { label: '用户管理', onClick: async () => { const s = sess || (await connectProfile(c)); if (s) openUsersTab(c) } },
                                sess && c.kind !== 'dm'
                                  ? { label: '新建数据库', onClick: () => { setNsName(''); setCreateNsModal({ profileId: c.id, level: 'catalog' }) } }
                                  : sess
                                    ? { label: '新建模式', onClick: () => { setNsName(''); setCreateNsModal({ profileId: c.id, level: 'schema' }) } }
                                    : { label: '', sep: true },
                                { label: isFav ? '取消收藏' : '收藏连接', onClick: async () => { await bridge.toggleFavorite(c.id); refreshStore() } },
                                { label: '编辑连接', onClick: () => setConnModal({ open: true, initial: c }) },
                                { label: '', sep: true },
                                {
                                  label: '删除连接',
                                  danger: true,
                                  onClick: async () => {
                                    if (!window.confirm(`确认删除连接 "${c.name}" 吗？`)) return
                                    await disconnectProfile(c.id)
                                    await bridge.deleteConnection(c.id)
                                    refreshStore()
                                  },
                                },
                              ])
                            }
                          >
                            {isExpanded ? <ChevronDown size={12} className="dim" /> : <ChevronRight size={12} className="dim" />}
                            <span className={`db-badge ${c.kind}`}>{dbKindShort(c.kind)}</span>
                            <span className="obj-name" title={`${c.host}:${c.port}`}>{c.name}</span>
                            {isFav && <Star size={11} className="amber" />}
                            <Dot tone={connectingIds[c.id] ? 'amber' : sess ? 'green' : 'gray'} />
                          </div>

                          {sess && isExpanded && (
                            <div style={{ paddingLeft: 14 }}>
                              <div
                                className="obj-tree-node"
                                onClick={() => openUsersTab(c)}
                                title="打开用户与权限管理"
                              >
                                <Users size={12} className="purple" />
                                <span className="obj-name">用户管理</span>
                              </div>
                              {(sess.levels.hasCatalog ? catalogCache[c.id] || [] : schemaCache[c.id] || []).map(ns => {
                                const nsKey = `ns:${c.id}:${ns}`
                                const nsOpen = !!expandedNodes[nsKey]
                                const hasSubSchema = sess.levels.hasCatalog && sess.levels.hasSchema
                                return (
                                  <div key={ns}>
                                    <div
                                      className="obj-tree-node"
                                      onClick={() =>
                                        toggleNode(nsKey, async () => {
                                          if (hasSubSchema) {
                                            const schs = await bridge.listSchemas(sess.sessionId, ns).catch(() => [])
                                            setSchemaCache(prev => ({ ...prev, [`${c.id}|${ns}`]: schs }))
                                          }
                                        })
                                      }
                                      onContextMenu={e =>
                                        showMenu(e, [
                                          {
                                            label: '新建查询',
                                            onClick: async () => {
                                              if (sess.kind === 'mysql' && sess.activeDatabase !== ns) {
                                                try {
                                                  const updated = await bridge.useContext(sess.sessionId, { database: ns })
                                                  setSessions(prev => ({ ...prev, [c.id]: updated }))
                                                } catch (err: any) {
                                                  notify(`切换数据库失败：${err?.message || String(err)}`)
                                                }
                                              } else if (sess.kind === 'dm' && sess.activeSchema !== ns) {
                                                try {
                                                  const updated = await bridge.useContext(sess.sessionId, { schema: ns })
                                                  setSessions(prev => ({ ...prev, [c.id]: updated }))
                                                } catch (err: any) {
                                                  notify(`切换模式失败：${err?.message || String(err)}`)
                                                }
                                              }
                                              openQueryTab(c)
                                            },
                                          },
                                          { label: '新建表', onClick: () => openDesignTab(c, hasSubSchema ? 'public' : ns) },
                                          { label: '', sep: true },
                                          {
                                            label: `删除${sess.levels.hasCatalog ? '库' : '模式'}`,
                                            danger: true,
                                            onClick: async () => {
                                              if (!window.confirm(`确定要删除 ${ns} 吗？此操作不可恢复！`)) return
                                              const sql = await bridge.previewDropObject({ kind: c.kind, name: ns, type: sess.levels.hasCatalog ? 'catalog' : 'schema' })
                                              await bridge.executeDdl(sess.sessionId, [sql])
                                              notify(`已删除 ${ns}`)
                                              const list = sess.levels.hasCatalog ? await bridge.listCatalogs(sess.sessionId) : await bridge.listSchemas(sess.sessionId)
                                              if (sess.levels.hasCatalog) setCatalogCache(p => ({ ...p, [c.id]: list }))
                                              else setSchemaCache(p => ({ ...p, [c.id]: list }))
                                            },
                                          },
                                        ])
                                      }
                                    >
                                      {nsOpen ? <ChevronDown size={11} className="dim" /> : <ChevronRight size={11} className="dim" />}
                                      <Database size={13} className="blue" />
                                      <span className="obj-name mono">{ns}</span>
                                    </div>

                                    {nsOpen && !hasSubSchema && (
                                      <ObjectTypeGroupList
                                        profile={c}
                                        types={DEFAULT_OBJECT_TYPES[c.kind]}
                                        catalog={sess.kind === 'mysql' ? ns : undefined}
                                        schema={sess.kind === 'mysql' ? undefined : ns}
                                        expandedNodes={expandedNodes}
                                        objectCache={objectCache}
                                        onToggleType={(type, force) => {
                                          const tk = `type:${c.id}:${ns}:${type}`
                                          if (force) loadObjects(c.id, sess.kind === 'mysql' ? ns : undefined, sess.kind === 'mysql' ? undefined : ns, type, true)
                                          else toggleNode(tk, () => loadObjects(c.id, sess.kind === 'mysql' ? ns : undefined, sess.kind === 'mysql' ? undefined : ns, type))
                                        }}
                                        onInspect={obj => inspectObject(c.id, ns, obj.name, obj.type)}
                                        onOpenData={obj => openDataTab(c, ns, obj.name)}
                                        onOpenDesign={obj => openDesignTab(c, ns, obj.name)}
                                        onNewTable={() => openDesignTab(c, ns)}
                                        onOpenRoutine={obj => openRoutineTab(c, ns, obj.name, obj.type)}
                                        onShowMenu={showMenu}
                                        onDropObject={async obj => {
                                          if (!window.confirm(`确定删除 ${OBJECT_TYPE_LABEL[obj.type]} ${obj.name} 吗？`)) return
                                          const sql = await bridge.previewDropObject({ kind: c.kind, schema: ns, name: obj.name, type: obj.type })
                                          await bridge.executeDdl(sess.sessionId, [sql])
                                          loadObjects(c.id, sess.kind === 'mysql' ? ns : undefined, sess.kind === 'mysql' ? undefined : ns, obj.type, true)
                                          notify(`已删除 ${obj.name}`)
                                        }}
                                        onTruncate={async obj => {
                                          if (!window.confirm(`确定清空表 ${obj.name} 的全部数据吗？`)) return
                                          await bridge.truncateTable(sess.sessionId, ns, obj.name)
                                          notify(`已清空表 ${obj.name}`)
                                        }}
                                      />
                                    )}

                                    {nsOpen && hasSubSchema && (
                                      <div style={{ paddingLeft: 12 }}>
                                        {(schemaCache[`${c.id}|${ns}`] || []).map(sch => {
                                          const sk = `sch:${c.id}:${ns}:${sch}`
                                          const sOpen = !!expandedNodes[sk]
                                          return (
                                            <div key={sch}>
                                              <div className="obj-tree-node" onClick={() => toggleNode(sk)}>
                                                {sOpen ? <ChevronDown size={11} className="dim" /> : <ChevronRight size={11} className="dim" />}
                                                <FolderOpen size={12} className="purple" />
                                                <span className="obj-name mono">{sch}</span>
                                              </div>
                                              {sOpen && (
                                                <ObjectTypeGroupList
                                                  profile={c}
                                                  types={DEFAULT_OBJECT_TYPES[c.kind]}
                                                  catalog={ns}
                                                  schema={sch}
                                                  expandedNodes={expandedNodes}
                                                  objectCache={objectCache}
                                                  onToggleType={(type, force) => {
                                                    const tk = `type:${c.id}:${ns}|${sch}:${type}`
                                                    if (force) loadObjects(c.id, ns, sch, type, true)
                                                    else toggleNode(tk, () => loadObjects(c.id, ns, sch, type))
                                                  }}
                                                  onInspect={obj => inspectObject(c.id, sch, obj.name, obj.type)}
                                                  onOpenData={obj => openDataTab(c, sch, obj.name)}
                                                  onOpenDesign={obj => openDesignTab(c, sch, obj.name)}
                                                  onNewTable={() => openDesignTab(c, sch)}
                                                  onOpenRoutine={obj => openRoutineTab(c, sch, obj.name, obj.type)}
                                                  onShowMenu={showMenu}
                                                  onDropObject={async obj => {
                                                    if (!window.confirm(`确定删除 ${obj.name} 吗？`)) return
                                                    const sql = await bridge.previewDropObject({ kind: c.kind, schema: sch, name: obj.name, type: obj.type })
                                                    await bridge.executeDdl(sess.sessionId, [sql])
                                                    loadObjects(c.id, ns, sch, obj.type, true)
                                                  }}
                                                  onTruncate={async obj => {
                                                    if (!window.confirm(`确定清空表 ${obj.name} 吗？`)) return
                                                    await bridge.truncateTable(sess.sessionId, sch, obj.name)
                                                  }}
                                                />
                                              )}
                                            </div>
                                          )
                                        })}
                                      </div>
                                    )}
                                  </div>
                                )
                              })}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )
              })}

              <div className="side-shortcuts">
                <div className="side-caption">快捷入口</div>
                <button type="button" className="shortcut-row" onClick={() => openUsersTab()}>
                  <Users size={14} className="purple" /> 用户管理
                </button>
                <button type="button" className="shortcut-row" onClick={() => openSingletonTab('compare')}>
                  <GitCompare size={14} className="blue" /> 结构比较
                </button>
                <button type="button" className="shortcut-row" onClick={() => openSingletonTab('migrate')}>
                  <ArrowLeftRight size={14} className="green" /> 跨库迁移
                </button>
                <button type="button" className="shortcut-row" onClick={() => openSingletonTab('backup', 'data-compare')}>
                  <DatabaseBackup size={14} className="amber" /> 数据比较与备份
                </button>
              </div>
            </div>

            <div className="side-bottom">
              <button type="button" className="btn btn-primary" onClick={() => setConnModal({ open: true })}>
                <Plus size={14} /> 新建连接
              </button>
            </div>
          </aside>
        )}

        {/* MAIN PANE */}
        <main className="main-pane">
          {activeTabId === 'home' && (
            <div className="work-scroll stack" style={{ padding: 20, gap: 16 }}>
              <div className="page-head">
                <div>
                  <h2 className="page-title">WYL DB 数据库工作台</h2>
                  <div className="page-hint">统一管理 MySQL、达梦 DM8、人大金仓 KingbaseES 与虚谷 XuguDB，支持建表改表、在线编辑、结构比较与跨库迁移。</div>
                </div>
                <div className="row" style={{ gap: 8 }}>
                  <button type="button" className="btn" onClick={() => openSingletonTab('compare')}><GitCompare size={14} /> 结构比较</button>
                  <button type="button" className="btn" onClick={() => openSingletonTab('migrate')}><ArrowLeftRight size={14} /> 跨库迁移</button>
                  <button type="button" className="btn btn-primary" onClick={() => setConnModal({ open: true })}><Plus size={14} /> 新建连接</button>
                </div>
              </div>

              {!store?.connections.length ? (
                <div className="card empty-center" style={{ minHeight: 260 }}>
                  <Database size={36} className="dim" />
                  <div style={{ fontSize: 15, color: 'var(--text)' }}>还没有保存的数据库连接</div>
                  <div className="dim" style={{ fontSize: 12.5 }}>点击「新建连接」添加 MySQL、达梦 DM8、人大金仓或虚谷 XuguDB 连接（凭据默认 AES-256-GCM 加密保存在本机）。</div>
                  <button type="button" className="btn btn-primary" onClick={() => setConnModal({ open: true })}><Plus size={14} /> 添加第一个连接</button>
                </div>
              ) : (
                <div className="grid-3">
                  {store.connections.map(c => {
                    const grp = store.groups.find(g => g.id === c.groupId)
                    const sess = sessions[c.id]
                    return (
                      <div key={c.id} className="card stack" style={{ gap: 10 }}>
                        <div className="between">
                          <div className="row" style={{ gap: 8 }}>
                            <span className={`db-badge ${c.kind}`}>{dbKindShort(c.kind)}</span>
                            <strong>{c.name}</strong>
                          </div>
                          <Dot tone={sess ? 'green' : 'gray'} />
                        </div>
                        <div className="dim mono" style={{ fontSize: 12 }}>
                          {c.username}@{c.host}:{c.port}{c.database ? `/${c.database}` : ''}
                        </div>
                        <div className="row" style={{ gap: 6 }}>
                          <Tag tone={grp?.envKind === 'prod' ? 'amber' : 'gray'}>{grp?.name || '默认'}</Tag>
                          <Tag tone="blue">{DB_KIND_LABEL[c.kind]}</Tag>
                          {c.readOnly && <Tag tone="gray">只读</Tag>}
                        </div>
                        <div className="row" style={{ gap: 6 }}>
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            onClick={async () => {
                              const s = sess || (await connectProfile(c))
                              if (s) openQueryTab(c)
                            }}
                          >
                            {sess ? '新建查询' : '连接并查询'}
                          </button>
                          <button type="button" className="btn btn-sm" onClick={() => setConnModal({ open: true, initial: c })}>编辑</button>
                          {sess && <button type="button" className="btn btn-sm" onClick={() => openUsersTab(c)}>用户</button>}
                          {sess && <button type="button" className="btn btn-sm" onClick={() => disconnectProfile(c.id)}>断开</button>}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {tabs.map(tab => {
            const visible = tab.tabId === activeTabId
            if (!visible) return null
            if (tab.kind === 'users') {
              return (
                <UsersView
                  key={tab.tabId}
                  connections={store?.connections || []}
                  sessions={sessions}
                  initialProfileId={tab.profileId}
                  initialSeq={tab.openSeq}
                  onNotify={notify}
                />
              )
            }
            if (tab.kind === 'compare') {
              return <CompareView key={tab.tabId} connections={store?.connections || []} sessions={sessions} onNotify={notify} />
            }
            if (tab.kind === 'migrate') {
              return <MigrateView key={tab.tabId} connections={store?.connections || []} sessions={sessions} onNotify={notify} />
            }
            if (tab.kind === 'backup') {
              return <ToolsView key={tab.tabId} connections={store?.connections || []} sessions={sessions} initialTab={tab.initialTab} onNotify={notify} />
            }
            if (tab.kind === 'history') {
              return (
                <HistoryView
                  key={tab.tabId}
                  history={store?.history || []}
                  snippets={store?.snippets || []}
                  onInsertSql={sqlText => {
                    const p = store?.connections.find(c => !!sessions[c.id]) || store?.connections[0]
                    if (p) openQueryTab(p, sqlText)
                    else notify('请先添加并连接一个数据库')
                  }}
                  onClearHistory={async () => {
                    await bridge.clearHistory()
                    refreshStore()
                  }}
                  onDeleteSnippet={async id => {
                    await bridge.deleteSnippet(id)
                    refreshStore()
                  }}
                />
              )
            }
            if (tab.kind === 'settings') {
              return (
                <SettingsView
                  key={tab.tabId}
                  preferences={store?.preferences || { theme: 'dark', highContrast: false, pageSize: 200, maxQueryRows: 50000, confirmProdWrite: true, editorFontSize: 13 }}
                  onSavePreferences={async patch => {
                    await bridge.savePreferences(patch)
                    refreshStore()
                  }}
                  onImportExportDone={refreshStore}
                  onNotify={notify}
                />
              )
            }

            const prof = store?.connections.find(c => c.id === tab.profileId)
            if (!prof) return null
            const sess = sessions[prof.id] || null
            const grp = store?.groups.find(g => g.id === prof.groupId)

            if (tab.kind === 'query') {
              return (
                <QueryView
                  key={tab.tabId}
                  tabId={tab.tabId}
                  profile={prof}
                  group={grp}
                  session={sess}
                  initialSql={tab.sql}
                  snippets={store?.snippets || []}
                  maxQueryRows={store?.preferences.maxQueryRows || 50000}
                  editorFontSize={store?.preferences.editorFontSize || 13}
                  onSqlChange={nextSql => setTabs(p => p.map(x => (x.tabId === tab.tabId && x.kind === 'query' ? { ...x, sql: nextSql } : x)))}
                  onSessionUpdate={info => setSessions(p => ({ ...p, [prof.id]: info }))}
                  onTxChange={inTx => setTabs(p => p.map(x => (x.tabId === tab.tabId && x.kind === 'query' ? { ...x, inTx } : x)))}
                  onReconnect={() => connectProfile(prof)}
                  onOpenHistory={() => openSingletonTab('history')}
                  onSaveSnippet={async (title, sqlText, kind) => {
                    await bridge.saveSnippet({ title, sql: sqlText, kind })
                    refreshStore()
                  }}
                  onNotify={notify}
                />
              )
            }
            if (tab.kind === 'data') {
              return (
                <DataView
                  key={tab.tabId}
                  profile={prof}
                  session={sess}
                  schema={tab.schema}
                  table={tab.table}
                  pageSize={store?.preferences.pageSize || 200}
                  onNotify={notify}
                />
              )
            }
            if (tab.kind === 'design') {
              return (
                <TableDesignerView
                  key={tab.tabId}
                  profile={prof}
                  session={sess}
                  schema={tab.schema}
                  tableName={tab.table}
                  onSaved={newName => {
                    loadObjects(prof.id, prof.kind === 'mysql' ? tab.schema : sess?.activeDatabase, prof.kind === 'mysql' ? undefined : tab.schema, 'table', true)
                    inspectObject(prof.id, tab.schema, newName, 'table')
                  }}
                  onNotify={notify}
                />
              )
            }
            if (tab.kind === 'routine') {
              return (
                <RoutineView
                  key={tab.tabId}
                  profile={prof}
                  session={sess}
                  schema={tab.schema}
                  name={tab.name}
                  objectType={tab.objectType}
                  onNotify={notify}
                />
              )
            }
            return null
          })}
        </main>

        {/* RIGHT INSPECTOR PANEL (mirrors wyl-ops device inspector) */}
        {inspectorOpen && (
          <aside className="compact-inspector" aria-label="对象信息面板">
            <div className="inspector-head">
              <div className="inspector-title">对象信息</div>
              {selectedObj && inspectedSession && (
                <button
                  type="button"
                  className="icon-btn"
                  style={{ width: 24, height: 24 }}
                  onClick={() => inspectObject(selectedObj.profileId, selectedObj.schema, selectedObj.name, selectedObj.type)}
                  title="刷新"
                >
                  <RefreshCw size={12} />
                </button>
              )}
            </div>

            {!selectedObj || !inspectedProfile ? (
              <div className="dim" style={{ fontSize: 12, padding: '16px 0' }}>
                在左侧对象树单击任意表、视图或程序对象，在此查看列、索引、DDL 预览及快捷操作。
              </div>
            ) : (
              <div className="stack" style={{ gap: 12, overflowY: 'auto', flex: 1 }}>
                <div>
                  <div className="row" style={{ gap: 6, marginBottom: 4 }}>
                    <span className={`db-badge ${inspectedProfile.kind}`}>{dbKindShort(inspectedProfile.kind)}</span>
                    <Tag tone="gray">{OBJECT_TYPE_LABEL[selectedObj.type]}</Tag>
                  </div>
                  <div className="mono" style={{ fontSize: 13.5, fontWeight: 700, wordBreak: 'break-all' }}>{selectedObj.name}</div>
                  {inspectorMeta?.comment && <div className="dim" style={{ fontSize: 11.5, marginTop: 2 }}>{inspectorMeta.comment}</div>}
                </div>

                {selectedObj.type === 'table' && (
                  <div style={{ borderTop: '1px solid var(--thin)', paddingTop: 8 }}>
                    <div className="side-caption" style={{ padding: '0 0 6px' }}>常用操作</div>
                    <div className="quick-tools-grid">
                      <button type="button" className="btn btn-sm" onClick={() => openDataTab(inspectedProfile, selectedObj.schema, selectedObj.name)}>浏览数据</button>
                      <button type="button" className="btn btn-sm" onClick={() => openDesignTab(inspectedProfile, selectedObj.schema, selectedObj.name)}>设计表</button>
                      <button type="button" className="btn btn-sm" onClick={() => openQueryTab(inspectedProfile, `SELECT * FROM ${selectedObj.schema ? `${selectedObj.schema}.` : ''}${selectedObj.name} LIMIT 100;`)}>查询 100</button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={async () => {
                          if (!inspectedSession) return
                          const fp = await bridge.saveFileDialog({ title: `导出 ${selectedObj.name}`, defaultPath: `${selectedObj.name}.csv`, filters: [{ name: 'CSV', extensions: ['csv'] }] })
                          if (!fp) return
                          const r = await bridge.exportTableCsv({ sessionId: inspectedSession.sessionId, schema: selectedObj.schema, tableName: selectedObj.name, filePath: fp })
                          notify(`已导出 ${r.rowCount} 行`)
                        }}
                      >
                        导出 CSV
                      </button>
                    </div>
                  </div>
                )}

                {selectedObj.type === 'table' && inspectorMeta && (
                  <>
                    <div style={{ borderTop: '1px solid var(--thin)', paddingTop: 8 }}>
                      <div className="inspector-kv"><span>列数量</span><span>{inspectorMeta.columns.length}</span></div>
                      <div className="inspector-kv"><span>主键</span><span>{inspectorMeta.primaryKey?.columns.join(', ') || '无'}</span></div>
                      <div className="inspector-kv"><span>索引 / 外键</span><span>{inspectorMeta.indexes.length} / {inspectorMeta.foreignKeys.length}</span></div>
                      {inspectorMeta.extra?.engine && <div className="inspector-kv"><span>引擎</span><span>{String(inspectorMeta.extra.engine)}</span></div>}
                      {inspectorMeta.extra?.tablespace && <div className="inspector-kv"><span>表空间</span><span>{String(inspectorMeta.extra.tablespace)}</span></div>}
                    </div>

                    <div style={{ borderTop: '1px solid var(--thin)', paddingTop: 8 }}>
                      <div className="side-caption" style={{ padding: '0 0 4px' }}>列 ({inspectorMeta.columns.length})</div>
                      {inspectorMeta.columns.map(col => (
                        <div key={col.name} className="inspector-col-row">
                          <span className="c-name">{col.name}{inspectorMeta.primaryKey?.columns.includes(col.name) ? ' 🔑' : ''}</span>
                          <span className="c-type">{col.type.raw}</span>
                        </div>
                      ))}
                    </div>
                  </>
                )}

                <div style={{ borderTop: '1px solid var(--thin)', paddingTop: 8 }}>
                  <div className="between" style={{ marginBottom: 4 }}>
                    <span className="side-caption" style={{ padding: 0 }}>DDL 预览</span>
                    {inspectorDdl && (
                      <button
                        type="button"
                        className="icon-btn"
                        style={{ width: 22, height: 22 }}
                        title="复制 DDL"
                        onClick={() => {
                          navigator.clipboard.writeText(inspectorDdl).catch(() => {})
                          notify('已复制 DDL')
                        }}
                      >
                        <Copy size={12} />
                      </button>
                    )}
                  </div>
                  <pre className="inspector-ddl" style={{ maxHeight: 160 }}>{inspectorDdl || '加载中…'}</pre>
                </div>
              </div>
            )}
          </aside>
        )}
      </div>

      {/* BOTTOM STATUS BAR matching WYL Ops */}
      <footer className="status-footer">
        <div className="status-footer-group">
          <Dot tone={activeSession ? 'green' : 'gray'} />
          <span>
            {activeSession
              ? `已连接 ${DB_KIND_LABEL[activeSession.kind]} · ${activeSession.info.version.slice(0, 40)}${activeSession.info.compatMode ? ` (${activeSession.info.compatMode})` : ''}`
              : `就绪 · 活跃连接 ${Object.keys(sessions).length}`}
          </span>
          {activeSession?.info.lengthInChar === false && (
            <Tag tone="amber">LENGTH_IN_CHAR=0</Tag>
          )}
          {activeSession && !activeSession.autoCommit && (
            <Tag tone={activeSession.inTransaction ? 'amber' : 'blue'}>{activeSession.inTransaction ? '未提交事务' : '手动事务'}</Tag>
          )}
        </div>
        <div className="status-footer-group">
          {toast && <span className="green">{toast}</span>}
          {!toast && jobText && <span className="dim mono">{jobText}</span>}
          <span className="dim">UTF-8</span>
        </div>
      </footer>

      {/* Context Menu */}
      {ctxMenu && (
        <div className="context-menu" style={{ left: ctxMenu.x, top: ctxMenu.y }} onClick={e => e.stopPropagation()}>
          {ctxMenu.items.map((it, i) =>
            it.sep ? (
              <div key={i} className="context-menu-sep" />
            ) : (
              <button
                key={i}
                type="button"
                className={`context-menu-item ${it.danger ? 'danger' : ''}`}
                onClick={() => {
                  setCtxMenu(null)
                  it.onClick?.()
                }}
              >
                {it.label}
              </button>
            ),
          )}
        </div>
      )}

      {/* Connection Editor Modal */}
      {connModal.open && (
        <ConnectionModal
          groups={store?.groups || []}
          initial={connModal.initial}
          initialError={connModal.initialError}
          defaultGroupId={connModal.groupId}
          onClose={() => setConnModal({ open: false })}
          onSaved={async () => {
            setConnModal({ open: false })
            await refreshStore()
            notify('连接已保存')
          }}
        />
      )}

      {/* One-time Password Prompt Modal */}
      {promptPwdModal && (
        <div className="modal-backdrop" onClick={() => { promptPwdModal.resolve(null); setPromptPwdModal(null) }}>
          <div className="modal-panel" style={{ width: 420 }} onClick={e => e.stopPropagation()}>
            <div className="modal-header"><strong>输入密码 · {promptPwdModal.profile.name}</strong></div>
            <div className="modal-body">
              <div className="dim mono" style={{ fontSize: 12, marginBottom: 8 }}>
                {promptPwdModal.profile.username}@{promptPwdModal.profile.host}:{promptPwdModal.profile.port}
              </div>
              <input
                autoFocus
                type="password"
                className="input-control mono"
                value={pwdDraft}
                onChange={e => setPwdDraft(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    promptPwdModal.resolve(pwdDraft)
                    setPromptPwdModal(null)
                  }
                }}
              />
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => { promptPwdModal.resolve(null); setPromptPwdModal(null) }}>取消</button>
              <button type="button" className="btn btn-primary" onClick={() => { promptPwdModal.resolve(pwdDraft); setPromptPwdModal(null) }}>连接</button>
            </div>
          </div>
        </div>
      )}

      {/* Create Database / Schema Modal (D09) */}
      {createNsModal && (
        <div className="modal-backdrop" onClick={() => setCreateNsModal(null)}>
          <div className="modal-panel" style={{ width: 440 }} onClick={e => e.stopPropagation()}>
            <div className="modal-header"><strong>新建{createNsModal.level === 'catalog' ? '数据库' : '模式'}</strong></div>
            <div className="modal-body stack" style={{ gap: 10 }}>
              <label className="field">
                <span className="field-label">名称</span>
                <input autoFocus className="input-control mono" value={nsName} onChange={e => setNsName(e.target.value)} placeholder="my_database" />
              </label>
              {store?.connections.find(c => c.id === createNsModal.profileId)?.kind === 'mysql' && (
                <label className="field">
                  <span className="field-label">字符集</span>
                  <select className="select-control" value={nsCharset} onChange={e => setNsCharset(e.target.value)}>
                    <option value="utf8mb4">utf8mb4</option>
                    <option value="utf8">utf8</option>
                    <option value="gbk">gbk</option>
                  </select>
                </label>
              )}
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setCreateNsModal(null)}>取消</button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={async () => {
                  const s = sessions[createNsModal.profileId]
                  if (!s || !nsName.trim()) return
                  try {
                    const sql = await bridge.previewCreateNamespace({ kind: s.kind, name: nsName.trim(), level: createNsModal.level, charset: nsCharset })
                    await bridge.executeDdl(s.sessionId, [sql])
                    const list = s.levels.hasCatalog ? await bridge.listCatalogs(s.sessionId) : await bridge.listSchemas(s.sessionId)
                    if (s.levels.hasCatalog) setCatalogCache(p => ({ ...p, [createNsModal.profileId]: list }))
                    else setSchemaCache(p => ({ ...p, [createNsModal.profileId]: list }))
                    setCreateNsModal(null)
                    notify(`创建成功：${nsName}`)
                  } catch (e: any) {
                    notify(`创建失败：${e?.message || String(e)}`)
                  }
                }}
              >
                创建
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function ObjectTypeGroupList({
  profile,
  types,
  catalog,
  schema,
  expandedNodes,
  objectCache,
  onToggleType,
  onInspect,
  onOpenData,
  onOpenDesign,
  onNewTable,
  onOpenRoutine,
  onShowMenu,
  onDropObject,
  onTruncate,
}: {
  profile: StoredConnection
  types: ObjectType[]
  catalog?: string
  schema?: string
  expandedNodes: Record<string, boolean>
  objectCache: Record<string, ObjectSummary[]>
  onToggleType: (type: ObjectType, force?: boolean) => void
  onInspect: (obj: ObjectSummary) => void
  onOpenData: (obj: ObjectSummary) => void
  onOpenDesign: (obj: ObjectSummary) => void
  onNewTable: () => void
  onOpenRoutine: (obj: ObjectSummary) => void
  onShowMenu: (e: React.MouseEvent, items: CtxMenuState['items']) => void
  onDropObject: (obj: ObjectSummary) => void
  onTruncate: (obj: ObjectSummary) => void
}) {
  const nsKey = schema && catalog ? `${catalog}|${schema}` : catalog || schema || ''
  return (
    <div style={{ paddingLeft: 12 }}>
      {types.map(type => {
        const tk = `type:${profile.id}:${nsKey}:${type}`
        const isOpen = !!expandedNodes[tk]
        const cacheKey = `${profile.id}|${catalog || ''}|${schema || ''}|${type}`
        const list = objectCache[cacheKey] || []
        return (
          <div key={type}>
            <div
              className="obj-tree-node"
              onClick={() => onToggleType(type)}
              onContextMenu={e =>
                onShowMenu(e, [
                  ...(type === 'table' ? [{ label: '新建表', onClick: onNewTable }] : []),
                  { label: '刷新', onClick: () => onToggleType(type, true) },
                ])
              }
            >
              {isOpen ? <ChevronDown size={11} className="dim" /> : <ChevronRight size={11} className="dim" />}
              <span className="obj-name">{OBJECT_TYPE_LABEL[type]}</span>
              {cacheKey in objectCache && <span className="obj-count">{list.length}</span>}
              <button
                type="button"
                className="obj-act"
                onClick={e => { e.stopPropagation(); onToggleType(type, true) }}
                title="刷新"
              >
                <RefreshCw size={11} />
              </button>
            </div>
            {isOpen && (
              <div style={{ paddingLeft: 12 }}>
                {list.map(obj => (
                  <div
                    key={obj.name}
                    className="obj-tree-node"
                    onClick={() => onInspect(obj)}
                    onDoubleClick={() => (type === 'table' ? onOpenData(obj) : onOpenRoutine(obj))}
                    onContextMenu={e =>
                      onShowMenu(
                        e,
                        type === 'table'
                          ? [
                              { label: '打开数据', onClick: () => onOpenData(obj) },
                              { label: '设计表', onClick: () => onOpenDesign(obj) },
                              { label: '', sep: true },
                              { label: '清空表 (TRUNCATE)', danger: true, onClick: () => onTruncate(obj) },
                              { label: '删除表 (DROP)', danger: true, onClick: () => onDropObject(obj) },
                            ]
                          : [
                              { label: '查看 / 编辑定义', onClick: () => onOpenRoutine(obj) },
                              { label: '', sep: true },
                              { label: `删除${OBJECT_TYPE_LABEL[type]}`, danger: true, onClick: () => onDropObject(obj) },
                            ],
                      )
                    }
                  >
                    {type === 'table' ? <Table2 size={12} className="green" /> : <FileCode2 size={12} className="dim" />}
                    <span className="obj-name mono">{obj.name}</span>
                    {type === 'table' && (
                      <button
                        type="button"
                        className="obj-act"
                        title="删除表"
                        onClick={e => { e.stopPropagation(); onDropObject(obj) }}
                      >
                        <Trash2 size={11} />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
