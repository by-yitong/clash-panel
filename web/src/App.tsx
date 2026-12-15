import { Suspense, lazy, memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import * as Select from '@radix-ui/react-select'
import * as Dialog from '@radix-ui/react-dialog'
import * as Switch from '@radix-ui/react-switch'
import * as Tabs from '@radix-ui/react-tabs'
import { toast, Toaster } from './toast'
import { NodeCard, nodeMeta, isDead, lastDelay, useIncremental, useProxies, type ConnPick } from './shared'

/* live mihomo views load as a separate chunk, prefetched at idle below so
   first paint stays light and tab switches are still instant */
const ConnectionsTab = lazy(() => import('./mihomo').then((m) => ({ default: m.ConnectionsTab })))
const GroupsTab = lazy(() => import('./mihomo').then((m) => ({ default: m.GroupsTab })))
const LiveRulesTab = lazy(() => import('./mihomo').then((m) => ({ default: m.LiveRulesTab })))
const LogsTab = lazy(() => import('./mihomo').then((m) => ({ default: m.LogsTab })))
/* hash routing: tab lives in the URL (#/subs) so refresh stays on the
   page and back/forward work, with no server-side fallback needed */
const TAB_IDS = ['rules', 'subs', 'template', 'connections', 'groups', 'liverules', 'logs', 'backup']
const tabFromHash = () => {
  const id = window.location.hash.replace(/^#\/?/, '').split(/[/?]/)[0]
  return TAB_IDS.includes(id) ? id : 'rules'
}
const TabFallback = () => (
  <div className="space-y-2 py-2" aria-label="加载中">
    <div className="skeleton w-2/3" /><div className="skeleton w-1/2" /><div className="skeleton w-3/5" />
  </div>
)

type Target = { type: string; group?: string; subId?: string; region?: string; node?: string }
type Sub = {
  id: string; name: string; url: string; ua: string
  intervalHours?: number; exclude?: string; prefix?: string
  healthCheck?: boolean; healthInterval?: number; mergeRules?: boolean
}
type SubInfo = { upload: number; download: number; total: number; expire: number; updated: number }
const DEFAULT_EXCLUDE = '发布页,官网,剩余流量,到期,订阅,Traffic,Expire,重置'
const newSub = (): Sub => ({
  id: '', name: '', url: '', ua: 'clash.meta',
  intervalHours: 24, exclude: DEFAULT_EXCLUDE, prefix: '', healthCheck: true, healthInterval: 300, mergeRules: true,
})
// Normalize a site-rule target: domain, single IP, or CIDR (1.2.3.0/24).
// Returns '' when the input looks like a CIDR but is invalid.
function normalizeRuleDomain(raw: string): string {
  const d = raw.trim().toLowerCase().replace(/^https?:\/\//, '')
  if (d.includes('/')) {
    const m = d.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/)
    if (m) {
      const octets = m.slice(1, 5).map(Number)
      const bits = Number(m[5])
      if (octets.every((o) => o <= 255) && bits <= 32) return d
      return ''
    }
    if (/^[0-9a-f:]+\/\d{1,3}$/.test(d)) return d // IPv6 CIDR, backend canonicalizes
    return d.split('/')[0] // domain with path
  }
  return d
}
function fmtBytes(n: number): string {
  if (!n) return '0 B'
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)))
  return (n / 1024 ** i).toFixed(i >= 3 ? 2 : 1) + ' ' + u[i]
}
function TrafficBar({ info }: { info?: SubInfo | null }) {
  if (!info || (!info.total && !info.expire)) return null
  const used = info.upload + info.download
  const pct = info.total ? Math.min(100, (used / info.total) * 100) : 0
  const days = info.expire ? Math.ceil((info.expire * 1000 - Date.now()) / 86400000) : null
  return (
    <span className="traffic">
      {info.total > 0 && (
        <>
          <span className="traffic-track"><span className="traffic-fill" data-warn={pct > 85}
            style={{ width: pct.toFixed(1) + '%' }} /></span>
          <span className="traffic-text">{fmtBytes(used)} / {fmtBytes(info.total)}（{pct.toFixed(0)}%）</span>
        </>
      )}
      {days !== null && (
        <span className="traffic-text">{days >= 0
          ? '到期 ' + new Date(info.expire * 1000).toLocaleDateString('zh-CN') + ' · 剩 ' + days + ' 天'
          : '已到期 ' + new Date(info.expire * 1000).toLocaleDateString('zh-CN')}</span>
      )}
    </span>
  )
}
type Rule = { id: string; domain: string; target: Target; name?: string; icon?: string; domains?: string[]; appId?: string }

// preset common apps: shown as cards, but only become a real rule once the
// user picks an exit; unconfigured apps fall through to subscription rules
type PresetApp = { appId: string; name: string; icon: string; domains: string[] }
// effective exit computed by the backend from the merged rule list
type AppExit = {
  target: string; source: 'manual' | 'chain' | 'subscription' | 'template' | 'fallback'
  rule: string; domain: string; mixed?: boolean; perDomain?: Record<string, string>
}
const PRESET_APPS: PresetApp[] = [
  { appId: 'github', name: 'GitHub', icon: '🐙', domains: ['github.com', 'githubusercontent.com', 'githubassets.com'] },
  { appId: 'claude', name: 'Muse', icon: '🤖', domains: ['claude.ai', 'anthropic.com'] },
  { appId: 'chatgpt', name: 'ChatGPT', icon: '💬', domains: ['chatgpt.com', 'openai.com'] },
  { appId: 'google', name: 'Google', icon: '🔍', domains: ['google.com', 'googleapis.com', 'gstatic.com', 'googleusercontent.com'] },
  { appId: 'youtube', name: 'YouTube', icon: '▶️', domains: ['youtube.com', 'youtu.be', 'googlevideo.com', 'ytimg.com'] },
  { appId: 'x', name: 'X', icon: '𝕏', domains: ['x.com', 'twitter.com', 'twimg.com', 't.co'] },
  { appId: 'telegram', name: 'Telegram', icon: '✈️', domains: ['telegram.org', 't.me'] },
  { appId: 'netflix', name: 'Netflix', icon: '🎬', domains: ['netflix.com', 'nflxvideo.net'] },
  { appId: 'spotify', name: 'Spotify', icon: '🎵', domains: ['spotify.com', 'scdn.co'] },
  { appId: 'discord', name: 'Discord', icon: '🎮', domains: ['discord.com', 'discord.gg', 'discordapp.com'] },
  { appId: 'reddit', name: 'Reddit', icon: '👽', domains: ['reddit.com', 'redd.it'] },
  { appId: 'microsoft', name: 'Microsoft', icon: '🪟', domains: ['microsoft.com', 'live.com', 'office.com'] },
  { appId: 'apple', name: 'Apple', icon: '🍎', domains: ['apple.com', 'icloud.com'] },
  { appId: 'amazon', name: 'Amazon', icon: '📦', domains: ['amazon.com', 'amazonaws.com'] },
  { appId: 'twitch', name: 'Twitch', icon: '🟣', domains: ['twitch.tv', 'ttvnw.net'] },
  { appId: 'wikipedia', name: 'Wikipedia', icon: '📚', domains: ['wikipedia.org', 'wikimedia.org'] },
]

// icon: image URL, emoji/text, or the site's own favicon when unset
function RuleIcon({ icon, domain, name }: { icon?: string; domain: string; name?: string }) {
  const [err, setErr] = useState(false)
  const isImg = !!icon && /^https?:\/\//.test(icon)
  const favicon = !icon && !err && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)
  return (
    <span className="app-icon" aria-hidden="true">
      {isImg ? <img src={icon} alt="" onError={() => setErr(true)} />
        : icon ? icon
        : favicon ? <img src={'https://' + domain + '/favicon.ico'} alt="" onError={() => setErr(true)} />
        : (name || domain).slice(0, 1).toUpperCase()}
    </span>
  )
}
type Template = { ai: boolean; media: boolean; cnDirect: boolean; telegram: boolean; github: boolean; x?: boolean }
type Chain = { id: string; enabled: boolean; name: string; type: string; server: string; port: number; username: string; hasPassword: boolean; group: string; front: Target; configured: boolean }
type Config = { subscriptions: Sub[]; rules: Rule[]; template: Template }
type Node = { name: string; type: string; region: string }
type BackupMeta = { id: string; createdAt: number; reason: string; subs: number; rules: number; chains: number }
type BackupConfirm =
  | { kind: 'restore'; meta: BackupMeta }
  | { kind: 'delete'; meta: BackupMeta }
  | { kind: 'export' }
  | { kind: 'import'; text: string; subs: number; rules: number; chains: number }

// mihomo group names are literal router config data, emoji included
const SUB_GROUP_PREFIX = '\u{1F4E6} '
const GROUPS = ['🚀 默认代理', '🇭🇰 香港', '🤖 AI', '🎬 流媒体', '🎯 国内直连', '🐟 漏网之鱼']

const NAV_ICONS: Record<string, React.ReactNode> = {
  rules: (<><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3Z" /></>),
  subs: (<><path d="m12 3 9 5-9 5-9-5 9-5Z" /><path d="m3 13 9 5 9-5" /></>),
  template: (<><circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><circle cx="18" cy="12" r="2.5" /><path d="M8 7.5 15.5 11M8 16.5 15.5 13" /></>),
  connections: (<path d="M3 12h4l2.5-6 4 12L16 12h5" />),
  groups: (<><path d="M5 7h9M18 7h1M5 17h3M12 17h7" /><circle cx="16" cy="7" r="2.2" /><circle cx="10" cy="17" r="2.2" /></>),
  liverules: (<><path d="M9 6h11M9 12h11M9 18h11" /><path d="m3.5 6 1.2 1.2L7 4.9M3.5 12l1.2 1.2L7 10.9M3.5 18l1.2 1.2L7 16.9" /></>),
  logs: (<><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m7 10 3 2.5-3 2.5M13 15h4" /></>),
  backup: (<><path d="M12 3v10M8 9.5 12 13.5 16 9.5" /><path d="M4 16.5V19a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2.5" /></>),
  more: (<><circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none" /><circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none" /></>),
}
function NavIcon({ name }: { name: string }) {
  return (
    <svg className="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{NAV_ICONS[name]}</svg>
  )
}

function targetValue(t: Target): string {
  if (t.type === 'all') return 'all'
  if (t.type === 'direct') return 'direct'
  if (t.type === 'group') return 'group:' + t.group
  if (t.type === 'sub') return 'sub:' + t.subId
  if (t.type === 'region') return 'region:' + t.subId + ':' + t.region
  if (t.type === 'node') return 'node:' + t.subId + ':' + t.node
  return 'group:🚀 默认代理'
}
function parseTarget(v: string): Target {
  if (v === 'all') return { type: 'all' }
  if (v === 'direct') return { type: 'direct' }
  const [kind, a, ...rest] = v.split(':')
  if (kind === 'group') return { type: 'group', group: [a, ...rest].join(':') }
  if (kind === 'sub') return { type: 'sub', subId: a }
  if (kind === 'region') return { type: 'region', subId: a, region: rest.join(':') }
  return { type: 'node', subId: a, node: rest.join(':') }
}

function SmallSelect({ value, onChange, label, children }: {
  value: string; onChange: (v: string) => void; label: string; children: React.ReactNode
}) {
  return (
    <Select.Root value={value} onValueChange={onChange}>
      <Select.Trigger className="select-trigger" aria-label={label}>
        <Select.Value /><Select.Icon>▾</Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content className="select-content" position="popper" sideOffset={4}>
          <Select.Viewport>{children}</Select.Viewport>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  )
}
const selItem = (v: string, text: string) => (
  <Select.Item key={v} className="select-item" value={v}><Select.ItemText>{text}</Select.ItemText></Select.Item>
)

/* cascade exit picker: type -> (group | subscription -> region / searchable node list) */
const TargetPicker = memo(function TargetPicker({ value, onChange, subs, nodes, delays, deads, testing, onTestNode, groups, allowAll }: {
  value: string; onChange: (v: string) => void
  subs: Sub[]; nodes: Record<string, Node[]>; delays: Record<string, number | null>
  deads?: Record<string, boolean>; testing?: Record<string, boolean>
  onTestNode?: (name: string) => void
  groups?: string[]; allowAll?: boolean
}) {
  const init = parseTarget(value)
  const [kind, setKind] = useState(init.type)
  const [subId, setSubId] = useState(init.subId || subs[0]?.id || '')
  const [search, setSearch] = useState('')
  const subNodes = nodes[subId] || []
  const regions = [...new Set(subNodes.map((n) => n.region))]
  const firstNode = subNodes[0]?.name || ''

  const pickKind = (k: string) => {
    setKind(k)
    if (k === 'all') onChange('all')
    else if (k === 'direct') onChange('direct')
    else if (k === 'group') onChange('group:🚀 默认代理')
    else if (k === 'sub') onChange('sub:' + subId)
    else if (k === 'region') onChange(`region:${subId}:${regions[0] || ''}`)
    else if (k === 'node' && firstNode) onChange(`node:${subId}:${firstNode}`)
  }
  const pickSub = (id: string) => {
    setSubId(id)
    const ns = nodes[id] || []
    if (kind === 'sub') onChange('sub:' + id)
    else if (kind === 'region') onChange(`region:${id}:${ns[0]?.region || ''}`)
    else if (kind === 'node' && ns[0]) onChange(`node:${id}:${ns[0].name}`)
  }
  const q = useDeferredValue(search).trim().toLowerCase()
  const shown = useMemo(
    () => (q ? subNodes.filter((n) => n.name.toLowerCase().includes(q) || n.region.includes(q)) : subNodes),
    [subNodes, q],
  )
  const byRegion = useMemo(() => {
    const m = new Map<string, Node[]>()
    shown.forEach((n) => m.set(n.region, [...(m.get(n.region) || []), n]))
    return m
  }, [shown])
  const nodeLimit = useIncremental(shown.length, subId + '|' + q)
  const pickNode = useCallback((name: string) => onChange(`node:${subId}:${name}`), [onChange, subId])

  return (
    <div className="space-y-2">
      <SmallSelect value={kind} onChange={pickKind} label="出口类型">
        {allowAll && selItem('all', '全部节点（手动选前置组）')}
        {selItem('direct', '直连')}
        {selItem('group', '策略组')}
        {selItem('sub', '整个订阅（全部节点测速）')}
        {selItem('region', '订阅的某个地区')}
        {selItem('node', '具体节点（钉死）')}
      </SmallSelect>
      {kind === 'group' && (
        <SmallSelect value={value.startsWith('group:') ? value.slice(6) : GROUPS[0]}
          onChange={(g) => onChange('group:' + g)} label="策略组">
          {(groups || GROUPS).map((g) => selItem(g, g))}
        </SmallSelect>
      )}
      {(kind === 'sub' || kind === 'region' || kind === 'node') && (
        <SmallSelect value={subId} onChange={pickSub} label="订阅">
          {subs.map((s) => selItem(s.id, '订阅 · ' + s.name))}
        </SmallSelect>
      )}
      {kind === 'region' && (
        <SmallSelect value={init.type === 'region' && init.subId === subId ? (init.region || '') : (regions[0] || '')}
          onChange={(rg) => onChange(`region:${subId}:${rg}`)} label="地区">
          {regions.map((rg) => selItem(rg, rg + '（' + subNodes.filter((n) => n.region === rg).length + ' 个节点）'))}
        </SmallSelect>
      )}
      {kind === 'node' && (
        <>
          <input className="input" value={search} placeholder="搜索节点，如 香港 / 08"
            onChange={(e) => setSearch(e.target.value)} />
          <div className="node-pick-list">
            {(() => {
              let budget = nodeLimit
              return [...byRegion.entries()].map(([rg, ns]) => {
                if (budget <= 0) return null
                const slice = ns.slice(0, budget)
                budget -= slice.length
                return (
                  <div key={rg}>
                    <p className="select-label">{rg}</p>
                    <div className="node-grid node-grid--pick">
                      {slice.map((n) => (
                        <NodeCard key={n.name} name={n.name} meta={n.type.toLowerCase()}
                          delay={delays[n.name] ?? null} dead={deads?.[n.name]} testing={testing?.[n.name]}
                          active={value === `node:${subId}:${n.name}`}
                          onClick={pickNode} onTest={onTestNode} />
                      ))}
                    </div>
                  </div>
                )
              })
            })()}
            {shown.length === 0 && <p className="p-3 text-sm text-muted">没有匹配的节点</p>}
          </div>
        </>
      )}
    </div>
  )
})

function fmtFetchedAt(sec: number) {
  const d = new Date(sec * 1000)
  const hm = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  return d.toDateString() === new Date().toDateString() ? hm : (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hm
}

export default function App() {
  const [cfg, setCfg] = useState<Config | null>(null)
  const [nodes, setNodes] = useState<Record<string, Node[]>>({})
  const [nodeErr, setNodeErr] = useState<Record<string, string>>({})
  const [subInfo, setSubInfo] = useState<Record<string, SubInfo | null>>({})
  const [ruleCounts, setRuleCounts] = useState<Record<string, number>>({})
  const [fetchedAt, setFetchedAt] = useState<Record<string, number>>({})
  const [refreshing, setRefreshing] = useState('')
  const [loadErr, setLoadErr] = useState('')
  const [busy, setBusy] = useState('')
  const [dirty, setDirty] = useState(false)
  const [ruleDialog, setRuleDialog] = useState<{ index: number | null; domain: string; target: string; name: string; icon: string } | null>(null)
  const [appDialog, setAppDialog] = useState<{ app: PresetApp; mode: 'auto' | 'manual'; target: string } | null>(null)
  const [appExits, setAppExits] = useState<Record<string, AppExit>>({})
  const [appQuery, setAppQuery] = useState('')
  const [subDialog, setSubDialog] = useState<Sub | null>(null)
  const [detailSubId, setDetailSubId] = useState<string | null>(null)
  const [detailQuery, setDetailQuery] = useState('')
  const [connDialog, setConnDialog] = useState<{
    domain: string; isIP: boolean; ruleIndex: number | null; ruleDomain: string
    current: string; target: string
  } | null>(null)
  const [chains, setChains] = useState<Chain[]>([])
  const [chainDialog, setChainDialog] = useState<(Chain & { password: string }) | null>(null)
  const [tab, setTabState] = useState(tabFromHash)
  const setTab = useCallback((next: string) => {
    setTabState(next)
    const hash = '#/' + next
    if (window.location.hash !== hash) window.location.hash = hash
  }, [])
  useEffect(() => {
    const onHash = () => setTabState(tabFromHash())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  /* unsaved edits live only in memory until apply; a refresh or close
     must not silently throw them away */
  useEffect(() => {
    if (!dirty) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault() }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [dirty])
  const [moreOpen, setMoreOpen] = useState(false)
  const [backups, setBackups] = useState<BackupMeta[] | null>(null)
  const [backupConfirm, setBackupConfirm] = useState<BackupConfirm | null>(null)
  const importFileRef = useRef<HTMLInputElement>(null)
  const proxies = useProxies(true)
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme || 'light')
  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark'
    setTheme(next)
    document.documentElement.dataset.theme = next
    try { localStorage.setItem('clash-panel-theme', next) } catch { /* ignore */ }
  }

  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/config')
      const c: Config = await r.json()
      setCfg(c)
      fetch('/api/chains').then((x) => x.json()).then((v) => setChains(Array.isArray(v) ? v : [])).catch(() => {})
      c.subscriptions.forEach(async (s) => {
        try {
          const nr = await fetch('/api/nodes/' + s.id)
          const data = await nr.json()
          if (!nr.ok) throw new Error(data.error || '拉取失败')
          setNodes((p) => ({ ...p, [s.id]: data.nodes || [] }))
          setSubInfo((p) => ({ ...p, [s.id]: data.info || null }))
          if (typeof data.ruleCount === 'number') setRuleCounts((p) => ({ ...p, [s.id]: data.ruleCount }))
          if (typeof data.fetchedAt === 'number' && data.fetchedAt > 0) setFetchedAt((p) => ({ ...p, [s.id]: data.fetchedAt }))
        } catch (e) {
          const m = String((e as Error).message)
          setNodeErr((p) => ({ ...p, [s.id]: m }))
          toast.error(s.name + ' 节点拉取失败：' + m + '，检查订阅链接后重新应用。',
            { key: 'node-err-' + s.id })
        }
      })
    } catch (e) {
      const m = '加载配置失败：' + String((e as Error).message)
      setLoadErr(m); toast.error(m)
    }
  }, [])
  useEffect(() => { load() }, [load])
  /* effective exit per preset app; sends the (possibly unsaved) config
     so switching an app previews correctly before apply */
  useEffect(() => {
    if (!cfg) return
    const t = window.setTimeout(() => {
      fetch('/api/app-exits', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apps: PRESET_APPS.map((a) => ({ appId: a.appId, domains: a.domains })),
          config: cfg,
        }),
      }).then((r) => r.json())
        .then((d) => { if (d && d.exits) setAppExits(d.exits) })
        .catch(() => { /* card falls back to plain 跟随订阅规则 */ })
    }, 250)
    return () => window.clearTimeout(t)
  }, [cfg])
  useEffect(() => {
    const idle = window.requestIdleCallback
      ? window.requestIdleCallback(() => { void import('./mihomo') }, { timeout: 3000 })
      : window.setTimeout(() => { void import('./mihomo') }, 1500)
    return () => {
      if (window.cancelIdleCallback) window.cancelIdleCallback(idle as number)
      else window.clearTimeout(idle as number)
    }
  }, [])
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    let raf = 0
    let lastH = -1
    let lastOff = -1
    const update = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        const off = Math.max(0, window.innerHeight - vv.height - vv.offsetTop)
        /* writing CSS vars on <html> invalidates style document-wide; the
           visualViewport scroll event fires all through page scroll, so
           only touch the DOM when the keyboard geometry actually changes */
        if (Math.abs(vv.height - lastH) < 1 && Math.abs(off - lastOff) < 1) return
        lastH = vv.height; lastOff = off
        document.documentElement.style.setProperty('--vvh', vv.height + 'px')
        document.documentElement.style.setProperty('--vv-offset', off + 'px')
      })
    }
    update()
    vv.addEventListener('resize', update)
    vv.addEventListener('scroll', update)
    return () => {
      cancelAnimationFrame(raf)
      vv.removeEventListener('resize', update); vv.removeEventListener('scroll', update)
    }
  }, [])

  const update = (c: Config) => { setCfg(c); setDirty(true) }

  const openEditSub = async (s: Sub) => {
    try {
      const r = await fetch('/api/subscriptions/' + s.id)
      if (!r.ok) throw new Error('load failed')
      setSubDialog(await r.json())
    } catch {
      setSubDialog(s)
    }
  }

  const refreshSub = async (s: Sub) => {
    setRefreshing(s.id)
    try {
      const r = await fetch('/api/subscriptions/' + s.id + '/refresh', { method: 'POST' })
      const data = await r.json()
      if (!r.ok) throw new Error(data.error || '刷新失败')
      setNodes((p) => ({ ...p, [s.id]: data.nodes || [] }))
      setSubInfo((p) => ({ ...p, [s.id]: data.info || null }))
      if (typeof data.ruleCount === 'number') setRuleCounts((p) => ({ ...p, [s.id]: data.ruleCount }))
      if (typeof data.fetchedAt === 'number' && data.fetchedAt > 0) setFetchedAt((p) => ({ ...p, [s.id]: data.fetchedAt }))
      setNodeErr((p) => { const n = { ...p }; delete n[s.id]; return n })
      toast.success(s.name + ' 已刷新，' + (data.nodes?.length ?? 0) + ' 个节点')
    } catch (e) {
      toast.error(s.name + ' 刷新失败：' + String((e as Error).message))
    } finally { setRefreshing('') }
  }

  const save = async (c: Config): Promise<boolean> => {
    const r = await fetch('/api/config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c) })
    if (!r.ok) { toast.error('保存失败'); return false }
    setCfg(await r.json()); setDirty(false); return true
  }

  const applyCfg = async (c: Config) => {
    setBusy('apply')
    try {
      if (!(await save(c))) return
      const r = await fetch('/api/apply', { method: 'POST' })
      const data = await r.json()
      if (!r.ok) throw new Error(data.error || '应用失败')
      toast.success('已应用到 OpenClash，OpenClash 正在重启，约 10 秒生效')
      load()
    } catch (e) {
      toast.error(String((e as Error).message))
    } finally { setBusy('') }
  }
  const apply = async () => { if (cfg) await applyCfg(cfg) }

  const loadBackups = useCallback(async () => {
    try {
      const r = await fetch('/api/backups')
      const data = await r.json()
      if (!r.ok) throw new Error(data.error || '加载备份失败')
      setBackups(Array.isArray(data) ? data : [])
    } catch (e) {
      toast.error(String((e as Error).message), { key: 'backups-load' })
    }
  }, [])
  useEffect(() => { if (tab === 'backup') void loadBackups() }, [tab, loadBackups])

  const manualBackup = async () => {
    setBusy('backup')
    try {
      const r = await fetch('/api/backups', { method: 'POST' })
      const data = await r.json()
      if (!r.ok) throw new Error(data.error || '备份失败')
      toast.success('已备份当前配置')
      await loadBackups()
    } catch (e) {
      toast.error(String((e as Error).message))
    } finally { setBusy('') }
  }

  // restore/import swap panel state only; OpenClash keeps the old config until apply
  const afterRestore = async (what: string) => {
    setBackupConfirm(null)
    await load()
    await loadBackups()
    setDirty(true)
    toast.success(what + '，点右上角同步图标应用到软路由生效')
  }

  const doBackupConfirm = async () => {
    if (!backupConfirm) return
    setBusy('backup')
    try {
      if (backupConfirm.kind === 'restore') {
        const r = await fetch('/api/backups/' + backupConfirm.meta.id + '/restore', { method: 'POST' })
        const data = await r.json()
        if (!r.ok) throw new Error(data.error || '恢复失败')
        await afterRestore('已恢复到该备份（恢复前配置已自动备份）')
      } else if (backupConfirm.kind === 'delete') {
        const r = await fetch('/api/backups/' + backupConfirm.meta.id, { method: 'DELETE' })
        if (!r.ok) throw new Error('删除备份失败')
        setBackupConfirm(null)
        toast.success('备份已删除')
        await loadBackups()
      } else if (backupConfirm.kind === 'export') {
        const r = await fetch('/api/backup/export')
        if (!r.ok) throw new Error('导出失败')
        const blob = await r.blob()
        const a = document.createElement('a')
        a.href = URL.createObjectURL(blob)
        a.download = 'clash-panel-backup-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.json'
        a.click()
        URL.revokeObjectURL(a.href)
        setBackupConfirm(null)
        toast.success('配置已导出，文件含订阅链接和链式凭据，妥善保管')
      } else {
        const r = await fetch('/api/backup/import', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: backupConfirm.text,
        })
        const data = await r.json()
        if (!r.ok) throw new Error(data.error || '导入失败')
        await afterRestore('配置已导入（导入前配置已自动备份）')
      }
    } catch (e) {
      toast.error(String((e as Error).message))
    } finally { setBusy('') }
  }

  const onImportFile = async (f: File | undefined) => {
    if (!f) return
    try {
      const text = await f.text()
      const doc = JSON.parse(text)
      if (doc?.version !== 1 || !Array.isArray(doc?.config?.subscriptions)
        || !Array.isArray(doc?.config?.rules) || !Array.isArray(doc?.chains)) {
        throw new Error('不是有效的面板备份文件')
      }
      setBackupConfirm({
        kind: 'import', text,
        subs: doc.config.subscriptions.length, rules: doc.config.rules.length, chains: doc.chains.length,
      })
    } catch (e) {
      toast.error('导入失败：' + String((e as Error).message))
    }
  }

  const targetLabel = (t: Target): string => {
    if (t.type === 'direct') return 'DIRECT 直连'
    if (t.type === 'group') return t.group || ''
    const sub = cfg?.subscriptions.find((x) => x.id === t.subId)
    if (t.type === 'sub') return (sub?.name || '') + '（全部节点测速）'
    if (t.type === 'region') return (sub?.name || '') + '-' + t.region
    return '钉死 · ' + t.node
  }
  const regionsOf = (subId: string) => [...new Set((nodes[subId] || []).map((n) => n.region))]
  const regionCounts = (subId: string) => {
    const counts = new Map<string, number>()
    ;(nodes[subId] || []).forEach((n) => counts.set(n.region, (counts.get(n.region) || 0) + 1))
    return [...counts.entries()].sort((a, b) => b[1] - a[1])
  }
  const detailSub = cfg?.subscriptions.find((s) => s.id === detailSubId) || null
  const deferredDetailQuery = useDeferredValue(detailQuery)
  const detailSections = useMemo(() => {
    if (!detailSubId) return []
    const dq = deferredDetailQuery.trim().toLowerCase()
    const byRegion = new Map<string, Node[]>()
    for (const n of nodes[detailSubId] || []) {
      if (dq && !n.name.toLowerCase().includes(dq) && !n.region.includes(dq)) continue
      byRegion.set(n.region, [...(byRegion.get(n.region) || []), n])
    }
    const counts = new Map<string, number>()
    for (const n of nodes[detailSubId] || []) counts.set(n.region, (counts.get(n.region) || 0) + 1)
    return [...byRegion.entries()]
      .sort((a, b) => (counts.get(b[0]) || 0) - (counts.get(a[0]) || 0))
      .map(([rg, ns]) => ({ rg, ns, total: counts.get(rg) || ns.length }))
  }, [nodes, detailSubId, deferredDetailQuery])
  const detailTotal = detailSections.reduce((a, x) => a + x.ns.length, 0)
  const detailLimit = useIncremental(detailTotal, (detailSubId || '') + '|' + deferredDetailQuery)
  const detailNowNode = detailSub
    ? proxies.groups.find((g) => g.name === SUB_GROUP_PREFIX + detailSub.name)?.now
    : undefined
  const handleDetailTest = useCallback((name: string) => { void proxies.testNode(name) }, [proxies])

  const pickConnection = useCallback((c: ConnPick) => {
    if (!cfg) return
    const host = (c.host || '').toLowerCase()
    const domain = host || c.destinationIP
    if (!domain) return
    // existing rule covering this host (exact or parent suffix), longest wins
    let ruleIndex: number | null = null
    cfg.rules.forEach((r, i) => {
      for (const raw of [r.domain, ...(r.domains || [])]) {
        const d = raw.toLowerCase()
        if (domain === d || domain.endsWith('.' + d)) {
          if (ruleIndex === null || d.length > cfg.rules[ruleIndex].domain.length) ruleIndex = i
        }
      }
    })
    setConnDialog({
      domain,
      isIP: !host,
      ruleIndex,
      ruleDomain: ruleIndex !== null ? cfg.rules[ruleIndex].domain : domain,
      current: (c.rule + (c.rulePayload ? ' ' + c.rulePayload : '') + ' → ' + [...c.chains].reverse().join(' → ')),
      target: ruleIndex !== null ? targetValue(cfg.rules[ruleIndex].target) : 'group:🚀 默认代理',
    })
  }, [cfg])
  const saveConnRule = async (andApply: boolean) => {
    if (!cfg || !connDialog) return
    const old = connDialog.ruleIndex !== null ? cfg.rules[connDialog.ruleIndex] : null
    const rule: Rule = {
      ...(old || {}),
      id: old ? old.id : '',
      domain: connDialog.ruleDomain,
      target: parseTarget(connDialog.target),
    }
    const rules = connDialog.ruleIndex !== null
      ? cfg.rules.map((r, j) => (j === connDialog.ruleIndex ? rule : r))
      : [...cfg.rules, rule]
    const next = { ...cfg, rules }
    setConnDialog(null)
    if (andApply) { await applyCfg(next) } else {
      update(next)
      toast.success('规则已保存（' + rule.domain + '），点右上角同步图标应用生效')
    }
  }

  const chainGroups = useMemo(
    () => [...new Set([...GROUPS, ...chains.filter((c) => c.enabled).map((c) => c.group || c.name)])],
    [chains],
  )
  const delays = useMemo(
    () => Object.fromEntries(Object.entries(proxies.nodes).map(([k, v]) => [k, lastDelay(v)])),
    [proxies.nodes],
  )
  const deads = useMemo(
    () => Object.fromEntries(Object.entries(proxies.nodes).map(([k, v]) => [k, isDead(v)])),
    [proxies.nodes],
  )
  const onRuleTarget = useCallback((v: string) => setRuleDialog((d) => (d ? { ...d, target: v } : d)), [])
  const onConnTarget = useCallback((v: string) => setConnDialog((d) => (d ? { ...d, target: v } : d)), [])
  const onChainFront = useCallback(
    (v: string) => setChainDialog((d) => (d ? { ...d, front: parseTarget(v) } : d)), [])
  const targetSelect = (value: string, onChange: (v: string) => void) => (
    <TargetPicker value={value} onChange={onChange} subs={cfg?.subscriptions || []} nodes={nodes} groups={chainGroups}
      delays={delays} deads={deads} testing={proxies.testing} onTestNode={proxies.testNode} />
  )
  const frontLabel = (c: Chain): string => {
    const t = c.front || { type: 'all' }
    if (t.type === 'all') return '全部节点手动选（' + (c.group || c.name) + '前置组）'
    if (t.type === 'direct') return '直连（无前置）'
    return targetLabel(t)
  }

  const stats = useMemo(() => ({
    subs: cfg?.subscriptions.length ?? 0,
    rules: cfg?.rules.length ?? 0,
    nodes: Object.values(nodes).reduce((a, b) => a + b.length, 0),
  }), [cfg, nodes])

  if (!cfg) {
    return (
      <div className="mx-auto max-w-[720px] px-2.5 py-10 sm:px-4 sm:py-16">
        <Toaster />
        <div className="card p-3 sm:p-6">
          <p className="text-sm text-muted">{loadErr || '正在加载配置…'}</p>
          {!loadErr && <div className="mt-6 space-y-3"><div className="skeleton w-2/3" /><div className="skeleton w-1/2" /><div className="skeleton w-3/5" /></div>}
        </div>
      </div>
    )
  }

  const templateOn = [cfg.template.ai, cfg.template.media, cfg.template.telegram, cfg.template.github, cfg.template.cnDirect]
    .filter(Boolean).length + (cfg.template.x !== false ? 1 : 0)
  // primary four stay in the mobile bottom bar; the rest collapse into 更多 there
  // array order is the desktop sidebar order — do not reorder
  const navItems: [string, string, string, string, boolean][] = [
    ['rules', '网站规则', '规则', String(stats.rules), false],
    ['subs', '订阅与节点', '订阅', String(stats.subs), false],
    ['template', '默认分流', '分流', templateOn + '/6', true],
    ['connections', '连接', '连接', '', false],
    ['groups', '策略组', '策略', proxies.groups.length ? String(proxies.groups.length) : '', false],
    ['liverules', '生效规则', '生效', '', true],
    ['logs', '日志', '日志', '', true],
    ['backup', '备份与恢复', '备份', backups ? String(backups.length) : '', true],
  ]
  const navMore = navItems.filter(([, , , , secondary]) => secondary)
  const inMore = navMore.some(([value]) => value === tab)

  return (
    <div className="mx-auto flex min-h-screen max-w-[1440px] flex-col lg:flex-row">
      <Tabs.Root value={tab} onValueChange={setTab} className="contents">
      <aside className="flex-none px-2.5 pt-3 sm:px-4 sm:pt-4 lg:pt-5 lg:sticky lg:top-0 lg:h-screen lg:w-[256px] lg:px-5 lg:py-6">
        <div className="flex flex-wrap items-center gap-2.5 px-0.5 sm:gap-3 sm:px-1">
          <span className="flex h-9 w-9 flex-none items-center justify-center rounded-xl bg-accent text-base font-bold text-white" aria-hidden="true">路</span>
          <div className="min-w-0">
            <h1 className="whitespace-nowrap text-base leading-tight">路由台</h1>
            <p className="whitespace-nowrap text-xs text-muted">Clash 规则面板</p>
          </div>
          <div className="ml-auto flex items-center gap-1">
            <button type="button"
              className={'sync-btn' + (dirty ? ' sync-btn--dirty' : ' sync-btn--ok')}
              onClick={() => { if (busy !== 'apply') { if (dirty) apply(); else toast.info('配置已同步到 OpenClash') } }}
              disabled={busy === 'apply'}
              title={busy === 'apply' ? '应用中…' : dirty ? '有未应用的修改，点击应用到软路由' : '配置已同步'}
              aria-label={busy === 'apply' ? '应用中' : dirty ? '有未应用的修改，点击应用到软路由' : '配置已同步'}>
              {busy === 'apply' ? (
                <svg className="sync-icon sync-icon--spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true">
                  <path d="M21 12a9 9 0 1 1-2.6-6.4" /><path d="M21 3v6h-6" />
                </svg>
              ) : dirty ? (
                <svg className="sync-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M7 18a4.5 4.5 0 1 1 .6-8.96A5.5 5.5 0 0 1 18.3 11 3.8 3.8 0 0 1 17.5 18H7Z" />
                  <path d="M12 12v6M9.5 15.5 12 13l2.5 2.5" />
                </svg>
              ) : (
                <svg className="sync-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M7 18a4.5 4.5 0 1 1 .6-8.96A5.5 5.5 0 0 1 18.3 11 3.8 3.8 0 0 1 17.5 18H7Z" />
                  <path d="m9.5 14.5 2 2 3.5-3.5" />
                </svg>
              )}
              {dirty && busy !== 'apply' && <span className="sync-dot" aria-hidden="true" />}
            </button>
            <button className="btn btn--ghost btn--small" onClick={toggleTheme} aria-label="切换深浅色">
              {theme === 'dark' ? '浅色' : '深色'}
            </button>
          </div>
        </div>
          <nav className="nav-bar mt-4 flex lg:mt-5 lg:flex-col lg:gap-1" aria-label="面板分区">
            <Tabs.List className="contents">
              {navItems.map(([value, full, short, count, secondary]) => (
                <Tabs.Trigger key={value} className={secondary ? 'nav-item nav-item--secondary' : 'nav-item'} value={value} aria-label={full}>
                  <NavIcon name={value} />
                  <span className="nav-label nav-label--full">{full}</span>
                  <span className="nav-label nav-label--short">{short}</span>
                  {count && <span className="nav-count">{count}</span>}
                </Tabs.Trigger>
              ))}
            </Tabs.List>
            <button type="button" className="nav-item nav-more" data-active={inMore}
              aria-label="更多" aria-haspopup="dialog" onClick={() => setMoreOpen(true)}>
              <NavIcon name="more" />
              <span className="nav-label nav-label--short">更多</span>
            </button>
          </nav>
      </aside>
          <main className="min-w-0 flex-1 px-2.5 pb-24 pt-2 sm:px-4 lg:px-6 lg:pb-12 lg:py-4">
            {/* overview cards only on the subscriptions page; elsewhere content sits at the top */}
            {tab === 'subs' && (
            <div className="grid grid-cols-4 gap-1 sm:gap-1.5 lg:gap-2">
              <div className="card stat-card">
                <p className="text-xs font-medium text-muted">订阅</p>
                <p className="stat-figure mt-1">{stats.subs}</p>
                <p className="mt-1 hidden text-xs text-muted lg:block">{cfg.subscriptions.map((x) => x.name).join('、') || '暂无'}</p>
              </div>
              <div className="card stat-card">
                <p className="text-xs font-medium text-muted">节点</p>
                <p className="stat-figure mt-1">{stats.nodes}</p>
                <p className="mt-1 hidden text-xs text-muted lg:block">{Object.keys(nodeErr).length ? '有订阅拉取失败' : '全部拉取正常'}</p>
              </div>
              <div className="card stat-card">
                <p className="text-xs font-medium text-muted"><span className="lg:hidden">规则</span><span className="hidden lg:inline">网站规则</span></p>
                <p className="stat-figure mt-1">{stats.rules}</p>
                <p className="mt-1 hidden truncate text-xs text-muted lg:block">{cfg.rules[0] ? (cfg.rules[0].name || cfg.rules[0].domain) + ' 等' : '暂无自定义规则'}</p>
              </div>
              <div className="card stat-card">
                <p className="text-xs font-medium text-muted"><span className="lg:hidden">分流</span><span className="hidden lg:inline">默认分流</span></p>
                <p className="stat-figure mt-1">{templateOn}<span className="text-sm text-muted lg:text-base">/6<span className="hidden lg:inline"> 开启</span></span></p>
                <p className="mt-1 hidden text-xs text-muted lg:block">{dirty ? '待应用' : '已应用到 OpenClash'}</p>
              </div>
            </div>
            )}

            <Toaster />

        <Tabs.Content value="rules" className="card mt-1.5 p-2.5 sm:mt-2 sm:p-4 lg:mt-3">
          <h2 className="text-lg">常用应用</h2>
          <p className="mt-0.5 text-sm text-muted">点卡片切换出口。没手动配置的应用走订阅自带规则；手动配置后优先于订阅规则。出口为当前实际命中的规则与节点。</p>
          <input className="input mt-3" value={appQuery} placeholder="搜索应用，如 GitHub / google.com"
            aria-label="搜索常用应用" onChange={(e) => setAppQuery(e.target.value)} />
          {(() => {
            const q = appQuery.trim().toLowerCase()
            const apps = PRESET_APPS.filter((a) => !q
              || a.name.toLowerCase().includes(q)
              || a.domains.some((d) => d.includes(q)))
            if (apps.length === 0) {
              return <p className="mt-4 text-sm text-muted">没有匹配「{appQuery.trim()}」的应用，换个名字或域名试试。</p>
            }
            /* follow group -> now -> ... down to the actual node */
            const resolveNode = (target: string): string => {
              let cur = target
              for (let i = 0; i < 8; i++) {
                const now = proxies.nodes[cur]?.now
                if (!now || now === cur) break
                cur = now
              }
              return cur
            }
            const sourceBadge = (rule: Rule | undefined, exit?: AppExit) => {
              if (rule) return <span className="badge badge--accent flex-none">手动</span>
              const label = !exit || exit.source === 'subscription' ? '订阅规则'
                : exit.source === 'chain' ? '链式代理' : '默认分流'
              return <span className="badge flex-none">{label}</span>
            }
            return (
          <ul className="mt-3 grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-4">
            {apps.map((app) => {
              const rule = cfg.rules.find((r) => r.appId === app.appId)
              const exit = appExits[app.appId]
              const node = exit ? resolveNode(exit.target) : ''
              const exitText = exit
                ? '出口 · ' + (exit.target === 'DIRECT' ? 'DIRECT 直连' : exit.target)
                  + (node && node !== exit.target ? ' → ' + node : '')
                  + (exit.mixed ? '（各域名不一）' : '')
                : rule ? '出口 · ' + targetLabel(rule.target) : '跟随订阅规则'
              const exitTitle = exit
                ? '命中规则 ' + exit.rule + (exit.perDomain
                  ? '\n' + Object.entries(exit.perDomain).map(([d, t]) => d + ' → ' + t).join('\n')
                  : '')
                : undefined
              return (
                <li key={app.appId}>
                  <button type="button" className="app-card" aria-label={'切换 ' + app.name + ' 出口'}
                    onClick={() => setAppDialog({
                      app, mode: rule ? 'manual' : 'auto',
                      target: rule ? targetValue(rule.target) : 'group:🚀 默认代理',
                    })}>
                    <span className="flex items-center gap-2">
                      <RuleIcon icon={app.icon} domain={app.domains[0]} name={app.name} />
                      <span className="min-w-0 flex-1 truncate text-left font-semibold">{app.name}</span>
                      {sourceBadge(rule, exit)}
                    </span>
                    <span className="mt-1.5 block truncate text-left text-xs text-muted">{app.domains.join('、')}</span>
                    <span className="mt-1 block truncate text-left text-sm" title={exitTitle}>
                      {exitText}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
            )
          })()}

          <h2 className="mt-6 text-lg">自定义规则</h2>
          <p className="mt-0.5 text-sm text-muted">手动加的网站或 IP，优先于订阅规则。</p>
          <div className="mt-3">
          <button className="btn btn--primary" onClick={() =>
            setRuleDialog({ index: null, domain: '', target: 'group:🚀 默认代理', name: '', icon: '' })}>添加网站</button>

          {cfg.rules.filter((r) => !r.appId).length === 0 ? (
            <p className="mt-8 text-sm text-muted">还没有自定义规则。添加一个域名或 IP，再选它走哪个订阅或节点。</p>
          ) : (
            <>
            <ul className="mt-2 space-y-1.5 sm:hidden">
              {cfg.rules.map((r, i) => r.appId ? null : (
                <li key={r.id || i} className="rule-card">
                  <div className="flex items-center gap-2">
                    <RuleIcon icon={r.icon} domain={r.domain} name={r.name} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{r.name || r.domain}</span>
                      {r.name && <span className="mono block truncate text-xs text-muted">{r.domain}</span>}
                    </span>
                    <button className="btn btn--small flex-none" onClick={() =>
                      setRuleDialog({ index: i, domain: r.domain, target: targetValue(r.target), name: r.name || '', icon: r.icon || '' })}>编辑</button>
                    <button className="btn btn--small btn--danger flex-none" aria-label={'删除 ' + (r.name || r.domain)} onClick={() =>
                      update({ ...cfg, rules: cfg.rules.filter((_, j) => j !== i) })}>删除</button>
                  </div>
                  <p className="text-sm text-muted">出口 · {targetLabel(r.target)}</p>
                </li>
              ))}
            </ul>
            <div className="mt-3 hidden overflow-x-auto rounded-xl bg-surface2 sm:block">
              <table className="w-full min-w-[640px] border-collapse">
                <thead><tr><th>网站</th><th className="w-[46%]">出口</th><th className="w-[150px]">操作</th></tr></thead>
                <tbody>
                  {cfg.rules.map((r, i) => r.appId ? null : (
                    <tr key={r.id || i}>
                      <td>
                        <span className="flex items-center gap-2">
                          <RuleIcon icon={r.icon} domain={r.domain} name={r.name} />
                          <span className="min-w-0">
                            <span className="block truncate font-medium">{r.name || r.domain}</span>
                            {r.name && <span className="mono block truncate text-xs text-muted">{r.domain}</span>}
                          </span>
                        </span>
                      </td>
                      <td className="text-sm">{targetLabel(r.target)}</td>
                      <td>
                        <span className="flex gap-2">
                          <button className="btn btn--small" onClick={() =>
                            setRuleDialog({ index: i, domain: r.domain, target: targetValue(r.target), name: r.name || '', icon: r.icon || '' })}>编辑</button>
                          <button className="btn btn--small btn--danger" onClick={() =>
                            update({ ...cfg, rules: cfg.rules.filter((_, j) => j !== i) })}>删除</button>
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            </>
          )}
          <p className="mt-4 text-xs text-muted">优先级：手动规则（含常用应用）&gt; 订阅自带规则 &gt; 默认分流。Tailscale 域名和 100.64.0.0/10 始终直连，不用配。</p>
                  </div>
        </Tabs.Content>

        <Tabs.Content value="subs" className="card mt-1.5 p-2.5 sm:mt-2 sm:p-4 lg:mt-3">
          <h2 className="text-lg">订阅与节点</h2>
          <p className="mt-0.5 text-sm text-muted">机场订阅列表，点卡片看节点详情。</p>
          <div className="mt-3">
          <button className="btn" onClick={() => setSubDialog(newSub())}>添加订阅</button>
          {cfg.subscriptions.length === 0 && (
            <p className="mt-8 text-sm text-muted">还没有订阅。添加机场订阅链接后，节点会出现在这里。</p>
          )}
          <ul className="mt-2 grid gap-2 sm:grid-cols-2">
          {cfg.subscriptions.map((s) => (
            <li key={s.id} className="sub-card">
              <button type="button" className="sub-card-main" onClick={() => { setDetailSubId(s.id); setDetailQuery('') }}
                aria-label={'查看 ' + s.name + ' 的节点'}>
                <span className="flex flex-wrap items-center gap-2">
                  <span className="text-base font-semibold">{s.name}</span>
                  {nodeErr[s.id] ? <span className="badge badge--warn">异常</span> : nodes[s.id] ? <span className="badge badge--accent">正常</span> : <span className="badge">拉取中</span>}
                  <span className="badge">{nodes[s.id] ? nodes[s.id].length + ' 个节点' : nodeErr[s.id] ? '拉取失败' : '拉取中…'}</span>
                  {fetchedAt[s.id] ? <span className="badge">更新于 {fmtFetchedAt(fetchedAt[s.id])}</span> : null}
                  {ruleCounts[s.id] ? <span className="badge">{s.mergeRules === false ? '订阅规则已关' : '合并规则 ' + ruleCounts[s.id] + ' 条'}</span> : null}
                </span>
                <span className="mt-1 block truncate text-xs text-muted">{s.url}</span>
                <TrafficBar info={subInfo[s.id]} />
                {nodes[s.id] && (
                  <span className="mt-2.5 flex flex-wrap gap-1.5">
                    {regionCounts(s.id).slice(0, 6).map(([rg, c]) => (
                      <span key={rg} className="region-chip">{rg} {c}</span>
                    ))}
                    {regionCounts(s.id).length > 6 && <span className="region-chip">+{regionCounts(s.id).length - 6} 地区</span>}
                  </span>
                )}
                {nodeErr[s.id] && <span className="mt-2 block text-xs text-muted">拉取失败，点编辑检查订阅链接。</span>}
              </button>
              <span className="sub-card-actions">
                <button className="btn btn--small" onClick={() => { setDetailSubId(s.id); setDetailQuery('') }}>查看节点</button>
                <button className="btn btn--small" disabled={refreshing === s.id}
                  onClick={() => refreshSub(s)}>{refreshing === s.id ? '刷新中…' : '刷新'}</button>
                <button className="btn btn--small" onClick={() => openEditSub(s)}>编辑</button>
                <button className="btn btn--small btn--danger" onClick={() =>
                  update({ ...cfg, subscriptions: cfg.subscriptions.filter((x) => x.id !== s.id) })}>删除</button>
              </span>
            </li>
          ))}
          </ul>

          <h3 className="mt-5 text-base font-semibold">链式代理</h3>
          <p className="mt-0.5 text-sm text-muted">必须套一层代理才能用的节点（如住宅 IP）：先经前置出口拨出，再连这个节点。保存后可在网站规则出口里选它的组。</p>
          <button className="btn mt-2" onClick={() => setChainDialog({
            id: '', enabled: true, name: '', type: 'socks5', server: '', port: 443,
            username: '', hasPassword: false, group: '', front: { type: 'all' }, configured: false, password: '',
          })}>添加链式代理</button>
          {chains.length === 0 && (
            <p className="mt-3 text-sm text-muted">还没有链式代理。</p>
          )}
          <ul className="mt-2 grid gap-2 sm:grid-cols-2">
            {chains.map((c) => (
              <li key={c.id} className="sub-card">
                <div className="sub-card-main">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-base font-semibold">{c.group || c.name}</span>
                    {c.enabled ? <span className="badge badge--accent">已启用</span> : <span className="badge">已停用</span>}
                    <span className="badge">{c.type}</span>
                  </span>
                  <span className="mt-1 block truncate text-xs text-muted">{c.name} · {c.server}:{c.port}</span>
                  <span className="mt-1 block text-xs text-muted">前置 · {frontLabel(c)}</span>
                </div>
                <span className="sub-card-actions">
                  <button className="btn btn--small" onClick={() => setChainDialog({ ...c, password: '' })}>编辑</button>
                  <button className="btn btn--small btn--danger" onClick={async () => {
                    const r = await fetch('/api/chains/' + c.id, { method: 'DELETE' })
                    if (r.ok) { setChains(await r.json()); setDirty(true); toast.success('已删除，点右上角同步图标应用生效') } else toast.error('删除链式代理失败')
                  }}>删除</button>
                </span>
              </li>
            ))}
          </ul>
                  </div>
        </Tabs.Content>

        <Tabs.Content value="template" className="card mt-1.5 p-2.5 sm:mt-2 sm:p-4 lg:mt-3">
          <h2 className="text-lg">默认分流</h2>
          <div className="mt-2">
          <p className="text-sm text-muted">没有被网站规则匹配的流量，按这里的分流走。</p>
          <div className="mt-4">
            {([
              ['ai', 'AI 服务', 'OpenAI、Claude、Gemini 走 🤖 AI 组'],
              ['media', '流媒体', 'YouTube、Netflix、Disney 走 🎬 流媒体组'],
              ['telegram', 'Telegram', '走 🚀 默认代理'],
              ['github', 'GitHub', '走 🚀 默认代理'],
              ['cnDirect', '国内直连', '国内域名和 IP 不走代理'],
            ] as [keyof Template, string, string][]).map(([key, label, desc]) => (
              <div key={key} className="mb-2 flex items-center gap-4 rounded-xl bg-surface2 px-3.5 py-3.5 last:mb-0">
                <Switch.Root className="switch" checked={cfg.template[key]} aria-label={label}
                  onCheckedChange={(v) => update({ ...cfg, template: { ...cfg.template, [key]: v } })}>
                  <Switch.Thumb className="switch-thumb" />
                </Switch.Root>
                <div>
                  <p className="text-sm font-semibold">{label}</p>
                  <p className="text-xs text-muted">{desc}</p>
                </div>
              </div>
            ))}
            <div className="mb-2 flex items-center gap-4 rounded-xl bg-surface2 px-3.5 py-3.5 last:mb-0">
              <Switch.Root className="switch" checked={cfg.template.x !== false} aria-label="X 平台"
                onCheckedChange={(v) => update({ ...cfg, template: { ...cfg.template, x: v } })}>
                <Switch.Thumb className="switch-thumb" />
              </Switch.Root>
              <div>
                <p className="text-sm font-semibold">X 平台</p>
                <p className="text-xs text-muted">x.com、twitter.com、twimg.com、t.co 走第一个链式代理节点</p>
              </div>
            </div>
          </div>
          <p className="mt-4 text-xs text-muted">其余流量走 🐟 漏网之鱼，默认指向 🚀 默认代理，可在策略页临时切换。</p>
                  </div>
        </Tabs.Content>
        <Tabs.Content value="connections" className="card mt-0 p-2.5 sm:p-4">
          <h2 className="sr-only">活跃连接</h2>
          <Suspense fallback={<TabFallback />}><ConnectionsTab onPick={pickConnection} /></Suspense>
        </Tabs.Content>
        <Tabs.Content value="groups" className="card mt-1.5 p-2.5 sm:mt-2 sm:p-4 lg:mt-3">
          <h2 className="text-lg">策略组</h2>
          <p className="mt-0.5 text-sm text-muted">各组当前节点与延迟，手动组可点选切换。</p>
          <div className="mt-2"><Suspense fallback={<TabFallback />}><GroupsTab proxies={proxies} /></Suspense></div>
        </Tabs.Content>
        <Tabs.Content value="liverules" className="card mt-1.5 p-2.5 sm:mt-2 sm:p-4 lg:mt-3">
          <h2 className="text-lg">生效规则</h2>
          <p className="mt-0.5 text-sm text-muted">mihomo 当前实际执行的规则，按顺序匹配。</p>
          <div className="mt-2"><Suspense fallback={<TabFallback />}><LiveRulesTab /></Suspense></div>
        </Tabs.Content>
        <Tabs.Content value="logs" className="card mt-0 p-2.5 sm:p-4">
          <h2 className="sr-only">日志</h2>
          {tab === 'logs' && <Suspense fallback={<TabFallback />}><LogsTab /></Suspense>}
        </Tabs.Content>
        <Tabs.Content value="backup" className="card mt-1.5 p-2.5 sm:mt-2 sm:p-4 lg:mt-3">
          <h2 className="text-lg">备份与恢复</h2>
          <p className="mt-0.5 text-sm text-muted">每次应用成功自动存一份配置快照（订阅、规则、分流、链式代理），保留最近 20 份。恢复只改面板配置，点右上角同步图标应用后软路由才生效。</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button className="btn btn--primary" disabled={busy === 'backup'} onClick={manualBackup}>立即备份</button>
            <button className="btn" disabled={busy === 'backup'}
              onClick={() => setBackupConfirm({ kind: 'export' })}>导出配置</button>
            <button className="btn" disabled={busy === 'backup'}
              onClick={() => importFileRef.current?.click()}>导入配置</button>
            <input ref={importFileRef} type="file" accept="application/json,.json" className="hidden"
              aria-label="选择备份文件"
              onChange={(e) => { void onImportFile(e.target.files?.[0]); e.target.value = '' }} />
          </div>
          <p className="mt-2 text-xs text-muted">导出的文件含订阅链接和链式代理凭据明文，妥善保管，不要发给别人。</p>
          {backups === null ? (
            <div className="mt-4 space-y-2" aria-label="加载中">
              <div className="skeleton w-2/3" /><div className="skeleton w-1/2" />
            </div>
          ) : backups.length === 0 ? (
            <p className="mt-6 text-sm text-muted">还没有备份。点一次同步图标应用配置，或点「立即备份」。</p>
          ) : (
            <ul className="mt-3 space-y-1.5">
              {backups.map((b) => (
                <li key={b.id} className="rule-card">
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate font-medium">
                      {new Date(b.createdAt * 1000).toLocaleString('zh-CN', { hour12: false })}
                    </span>
                    <span className="badge flex-none">{b.reason || '备份'}</span>
                    <button className="btn btn--small flex-none" disabled={busy === 'backup'}
                      onClick={() => setBackupConfirm({ kind: 'restore', meta: b })}>恢复</button>
                    <button className="btn btn--small btn--danger flex-none" disabled={busy === 'backup'}
                      aria-label="删除这份备份"
                      onClick={() => setBackupConfirm({ kind: 'delete', meta: b })}>删除</button>
                  </div>
                  <p className="text-sm text-muted">{b.subs} 个订阅 · {b.rules} 条规则 · {b.chains} 个链式代理</p>
                </li>
              ))}
            </ul>
          )}
        </Tabs.Content>
          </main>
      </Tabs.Root>


      <Dialog.Root open={moreOpen} onOpenChange={setMoreOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content className="dialog-content dialog-content--more" onOpenAutoFocus={(e) => e.preventDefault()}>
            <Dialog.Title className="text-lg">更多</Dialog.Title>
            <Dialog.Description className="sr-only">默认分流、生效规则、日志和备份与恢复</Dialog.Description>
            <ul className="more-list">
              {navMore.map(([value, full, , count]) => (
                <li key={value}>
                  <button type="button" className="more-item" data-active={tab === value}
                    onClick={() => { setTab(value); setMoreOpen(false) }}>
                    <span className="more-item-icon"><NavIcon name={value} /></span>
                    <span className="flex-1 text-left">{full}</span>
                    {count && <span className="badge">{count}</span>}
                    {tab === value && <span className="badge badge--accent">当前</span>}
                  </button>
                </li>
              ))}
            </ul>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root open={backupConfirm !== null} onOpenChange={(o) => { if (!o) setBackupConfirm(null) }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content className="dialog-content" onOpenAutoFocus={(e) => e.preventDefault()}>
            <Dialog.Title className="text-lg">
              {backupConfirm?.kind === 'restore' && '恢复这份备份？'}
              {backupConfirm?.kind === 'delete' && '删除这份备份？'}
              {backupConfirm?.kind === 'export' && '导出配置？'}
              {backupConfirm?.kind === 'import' && '导入这份配置？'}
            </Dialog.Title>
            <Dialog.Description className="mt-1 text-sm text-muted">
              {backupConfirm?.kind === 'restore' && (
                new Date(backupConfirm.meta.createdAt * 1000).toLocaleString('zh-CN', { hour12: false })
                + ' · ' + backupConfirm.meta.subs + ' 个订阅 · ' + backupConfirm.meta.rules + ' 条规则 · '
                + backupConfirm.meta.chains + ' 个链式代理。当前配置会先自动备份，恢复后点右上角同步图标应用生效。')}
              {backupConfirm?.kind === 'delete' && '删除后不能恢复，其他备份不受影响。'}
              {backupConfirm?.kind === 'export' && '导出文件含订阅链接和链式代理凭据明文，拿到文件的人就能用你的订阅和代理。妥善保管，不要发给别人。'}
              {backupConfirm?.kind === 'import' && (
                backupConfirm.subs + ' 个订阅 · ' + backupConfirm.rules + ' 条规则 · ' + backupConfirm.chains
                + ' 个链式代理，将覆盖当前面板配置。当前配置会先自动备份，导入后点右上角同步图标应用生效。')}
            </Dialog.Description>
            <div className="dialog-actions mt-5">
              <button className={'btn ' + (backupConfirm?.kind === 'delete' ? 'btn--danger' : 'btn--primary')}
                disabled={busy === 'backup'} onClick={() => void doBackupConfirm()}>
                {backupConfirm?.kind === 'restore' && '恢复'}
                {backupConfirm?.kind === 'delete' && '删除'}
                {backupConfirm?.kind === 'export' && '导出'}
                {backupConfirm?.kind === 'import' && '导入'}
              </button>
              <Dialog.Close className="btn">取消</Dialog.Close>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root open={ruleDialog !== null} onOpenChange={(o) => { if (!o) setRuleDialog(null) }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content className="dialog-content" onOpenAutoFocus={(e) => e.preventDefault()}>
            <Dialog.Title className="text-lg">{ruleDialog?.index === null ? '添加网站规则' : '编辑网站规则'}</Dialog.Title>
            <Dialog.Description className="mt-1 text-sm text-muted">这个网站或 IP 的流量走哪个出口。</Dialog.Description>
            {ruleDialog && (
              <div className="mt-5 space-y-4">
                <div className="grid grid-cols-[1fr_96px] gap-3">
                  <label className="block text-sm font-medium">名称（可选）
                    <input className="input mt-1" value={ruleDialog.name} placeholder="如 我的博客，留空显示网址"
                      onChange={(e) => setRuleDialog({ ...ruleDialog, name: e.target.value })} />
                  </label>
                  <label className="block text-sm font-medium">图标（可选）
                    <input className="input mt-1" value={ruleDialog.icon} placeholder="emoji 或图片链接"
                      onChange={(e) => setRuleDialog({ ...ruleDialog, icon: e.target.value })} />
                  </label>
                </div>
                <label className="block text-sm font-medium">域名或 IP
                  <input className="input mt-1" value={ruleDialog.domain} placeholder="如 bilibili.com 或 203.0.113.10"
                    onChange={(e) => setRuleDialog({ ...ruleDialog, domain: e.target.value })} />
                  <span className="mt-1 block text-xs font-normal text-muted">填 IP 自动按单 IP 规则，填 1.2.3.0/24 按网段规则。</span>
                </label>
                <div className="block text-sm font-medium">出口
                  <div className="mt-1">{targetSelect(ruleDialog.target, onRuleTarget)}</div>
                </div>
                <div className="dialog-actions">
                  <button className="btn btn--primary" disabled={!ruleDialog.domain.trim()}
                    onClick={() => {
                      const d = normalizeRuleDomain(ruleDialog.domain)
                      if (!d) { toast.error('IP 网段格式不对，如 1.2.3.0/24'); return }
                      const old = ruleDialog.index !== null ? cfg.rules[ruleDialog.index] : null
                      const rule: Rule = {
                        ...(old || {}),
                        id: old ? old.id : '', domain: d, target: parseTarget(ruleDialog.target),
                        name: ruleDialog.name.trim() || undefined,
                        icon: ruleDialog.icon.trim() || undefined,
                      }
                      const rules = ruleDialog.index !== null
                        ? cfg.rules.map((r, j) => (j === ruleDialog.index ? rule : r))
                        : [...cfg.rules, rule]
                      update({ ...cfg, rules })
                      setRuleDialog(null)
                    }}>保存</button>
                  <Dialog.Close className="btn">取消</Dialog.Close>
                </div>
              </div>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>


      <Dialog.Root open={appDialog !== null} onOpenChange={(o) => { if (!o) setAppDialog(null) }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content className="dialog-content" onOpenAutoFocus={(e) => e.preventDefault()}>
            {appDialog && (
              <>
                <Dialog.Title className="text-lg">
                  <span className="flex items-center gap-2">
                    <RuleIcon icon={appDialog.app.icon} domain={appDialog.app.domains[0]} name={appDialog.app.name} />
                    {appDialog.app.name}
                  </span>
                </Dialog.Title>
                <Dialog.Description className="mt-1 text-sm text-muted">
                  覆盖 {appDialog.app.domains.join('、')}。跟随订阅规则时不生成手动规则；手动指定后优先于订阅规则。
                </Dialog.Description>
                <div className="mt-5 space-y-4">
                  <div className="block text-sm font-medium">出口方式
                    <div className="mt-1">
                      <SmallSelect value={appDialog.mode} label="出口方式"
                        onChange={(v) => setAppDialog({ ...appDialog, mode: v as 'auto' | 'manual' })}>
                        {selItem('auto', '跟随订阅规则（不手动配置）')}
                        {selItem('manual', '手动指定出口')}
                      </SmallSelect>
                    </div>
                  </div>
                  {appDialog.mode === 'manual' && (
                    <div className="block text-sm font-medium">出口
                      <div className="mt-1">{targetSelect(appDialog.target,
                        (v) => setAppDialog((d) => (d ? { ...d, target: v } : d)))}</div>
                    </div>
                  )}
                  <div className="dialog-actions">
                    <button className="btn btn--primary" onClick={() => {
                      const app = appDialog.app
                      const rest = cfg.rules.filter((r) => r.appId !== app.appId)
                      const rules = appDialog.mode === 'auto' ? rest : [...rest, {
                        id: cfg.rules.find((r) => r.appId === app.appId)?.id || '',
                        appId: app.appId, name: app.name, icon: app.icon,
                        domain: app.domains[0], domains: app.domains.slice(1),
                        target: parseTarget(appDialog.target),
                      }]
                      update({ ...cfg, rules })
                      setAppDialog(null)
                      toast.success(app.name + (appDialog.mode === 'auto' ? ' 已恢复跟随订阅规则' : ' 出口已保存') + '，点右上角同步图标应用生效')
                    }}>保存</button>
                    <Dialog.Close className="btn">取消</Dialog.Close>
                  </div>
                </div>
              </>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root open={connDialog !== null} onOpenChange={(o) => { if (!o) setConnDialog(null) }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content className="dialog-content" onOpenAutoFocus={(e) => e.preventDefault()}>
            <Dialog.Title className="text-lg">为这个连接配置出口</Dialog.Title>
            <Dialog.Description className="mt-1 text-sm text-muted">
              保存后{connDialog?.ruleIndex !== null ? '更新' : '新建'}一条网站规则，应用后新连接按新出口走。
            </Dialog.Description>
            {connDialog && (
              <div className="mt-5 space-y-4">
                <div>
                  <p className="mono break-all font-medium">{connDialog.domain}</p>
                  <p className="mt-1 text-sm text-muted">当前 · {connDialog.current}</p>
                  {connDialog.isIP && (
                    <p className="mt-1 text-xs text-muted">纯 IP 连接（域名未知），按 IP-CIDR /32 建规则；对方 IP 变化后需重新配置。</p>
                  )}
                  {connDialog.ruleIndex !== null && connDialog.ruleDomain !== connDialog.domain && (
                    <p className="mt-1 text-xs text-muted">已有规则 {connDialog.ruleDomain} 覆盖这个域名（含子域名），保存将更新那条规则。</p>
                  )}
                  {connDialog.ruleIndex !== null && connDialog.ruleDomain === connDialog.domain && (
                    <p className="mt-1 text-xs text-muted">已有同名规则，保存将更新它的出口。</p>
                  )}
                </div>
                <div className="block text-sm font-medium">出口
                  <div className="mt-1">{targetSelect(connDialog.target, onConnTarget)}</div>
                </div>
                <div className="dialog-actions">
                  <button className="btn btn--primary" disabled={busy === 'apply'}
                    onClick={() => saveConnRule(true)}>{busy === 'apply' ? '应用中…' : '保存并应用'}</button>
                  <button className="btn" onClick={() => saveConnRule(false)}>仅保存</button>
                  <Dialog.Close className="btn">取消</Dialog.Close>
                </div>
              </div>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root open={subDialog !== null} onOpenChange={(o) => { if (!o) setSubDialog(null) }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content className="dialog-content" onOpenAutoFocus={(e) => e.preventDefault()}>
            <Dialog.Title className="text-lg">{subDialog?.id ? '编辑订阅' : '添加订阅'}</Dialog.Title>
            <Dialog.Description className="mt-1 text-sm text-muted">订阅链接只存在这台机器上，编辑时完整显示。</Dialog.Description>
            {subDialog && (
              <div className="mt-5 space-y-4">
                <label className="block text-sm font-medium">名称
                  <input className="input mt-1" value={subDialog.name} placeholder="如 机场A"
                    onChange={(e) => setSubDialog({ ...subDialog, name: e.target.value })} />
                </label>
                <label className="block text-sm font-medium">订阅链接
                  <textarea className="input input--url mt-1" rows={3} value={subDialog.url} placeholder="https://…"
                    onChange={(e) => setSubDialog({ ...subDialog, url: e.target.value })} />
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <label className="block text-sm font-medium">自动更新（小时）
                    <input className="input mt-1" type="number" min={1} max={720} inputMode="numeric"
                      value={subDialog.intervalHours ?? 24}
                      onChange={(e) => setSubDialog({ ...subDialog, intervalHours: Math.max(1, Number(e.target.value) || 24) })} />
                  </label>
                  <label className="block text-sm font-medium">节点名前缀
                    <input className="input mt-1" value={subDialog.prefix || ''} placeholder="可选，如 A-"
                      onChange={(e) => setSubDialog({ ...subDialog, prefix: e.target.value })} />
                  </label>
                </div>
                <label className="block text-sm font-medium">排除节点关键词
                  <textarea className="input mt-1" rows={2} value={subDialog.exclude ?? DEFAULT_EXCLUDE}
                    placeholder="逗号分隔，节点名含这些词就丢弃；清空表示不排除"
                    onChange={(e) => setSubDialog({ ...subDialog, exclude: e.target.value })} />
                  <span className="mt-1 block text-xs font-normal text-muted">用来去掉官网、剩余流量这类假节点。</span>
                </label>
                <div className="flex items-center gap-3">
                  <Switch.Root className="switch" checked={subDialog.healthCheck !== false} aria-label="健康检查"
                    onCheckedChange={(v) => setSubDialog({ ...subDialog, healthCheck: v })}>
                    <Switch.Thumb className="switch-thumb" />
                  </Switch.Root>
                  <div className="flex-1">
                    <p className="text-sm font-medium">健康检查</p>
                    <p className="text-xs text-muted">定时测节点延迟，自动避开挂掉的节点</p>
                  </div>
                  <label className="block w-28 text-sm font-medium">间隔（秒）
                    <input className="input mt-1" type="number" min={30} max={3600} inputMode="numeric"
                      disabled={subDialog.healthCheck === false}
                      value={subDialog.healthInterval ?? 300}
                      onChange={(e) => setSubDialog({ ...subDialog, healthInterval: Math.max(30, Number(e.target.value) || 300) })} />
                  </label>
                </div>
                <div className="flex items-center gap-3">
                  <Switch.Root className="switch" checked={subDialog.mergeRules !== false} aria-label="合并订阅规则"
                    onCheckedChange={(v) => setSubDialog({ ...subDialog, mergeRules: v })}>
                    <Switch.Thumb className="switch-thumb" />
                  </Switch.Root>
                  <div className="flex-1">
                    <p className="text-sm font-medium">合并订阅规则</p>
                    <p className="text-xs text-muted">把订阅自带的分流规则并入配置（网站规则优先，组名自动映射）</p>
                  </div>
                </div>
                <label className="block text-sm font-medium">User-Agent
                  <input className="input mt-1" value={subDialog.ua} placeholder="clash.meta"
                    onChange={(e) => setSubDialog({ ...subDialog, ua: e.target.value })} />
                </label>
                <div className="dialog-actions">
                  <button className="btn btn--primary" disabled={!subDialog.name.trim() || !subDialog.url.trim()}
                    onClick={async () => {
                      const subs = subDialog.id
                        ? cfg.subscriptions.map((s) => (s.id === subDialog.id ? subDialog : s))
                        : [...cfg.subscriptions, subDialog]
                      const next = { ...cfg, subscriptions: subs }
                      if (await save(next)) { setSubDialog(null); load() }
                    }}>保存订阅</button>
                  <Dialog.Close className="btn">取消</Dialog.Close>
                </div>
              </div>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root open={chainDialog !== null} onOpenChange={(o) => { if (!o) setChainDialog(null) }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content className="dialog-content" onOpenAutoFocus={(e) => e.preventDefault()}>
            <Dialog.Title className="text-lg">{chainDialog?.id ? '编辑链式代理' : '添加链式代理'}</Dialog.Title>
            <Dialog.Description className="mt-1 text-sm text-muted">经前置出口链式拨出的节点，凭据只存这台机器，密码不回显。</Dialog.Description>
            {chainDialog && (
              <div className="mt-5 space-y-4">
                <div className="flex items-center gap-3">
                  <Switch.Root className="switch" checked={chainDialog.enabled} aria-label="启用链式代理"
                    onCheckedChange={(v) => setChainDialog({ ...chainDialog, enabled: v })}>
                    <Switch.Thumb className="switch-thumb" />
                  </Switch.Root>
                  <div>
                    <p className="text-sm font-medium">启用</p>
                    <p className="text-xs text-muted">停用后生成配置不再注入该节点和两个组</p>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <label className="block text-sm font-medium">节点名
                    <input className="input mt-1" value={chainDialog.name} placeholder="chain-node-1"
                      onChange={(e) => setChainDialog({ ...chainDialog, name: e.target.value })} />
                  </label>
                  <label className="block text-sm font-medium">类型
                    <span className="mt-1 block">{/* small select */}
                      <SmallSelect value={chainDialog.type || 'socks5'} label="节点类型"
                        onChange={(v) => setChainDialog({ ...chainDialog, type: v })}>
                        {selItem('socks5', 'socks5')}
                        {selItem('http', 'http')}
                      </SmallSelect>
                    </span>
                  </label>
                </div>
                <div className="grid grid-cols-[1fr_110px] gap-3">
                  <label className="block text-sm font-medium">服务器
                    <input className="input mt-1" value={chainDialog.server} placeholder="域名或 IP"
                      onChange={(e) => setChainDialog({ ...chainDialog, server: e.target.value })} />
                  </label>
                  <label className="block text-sm font-medium">端口
                    <input className="input mt-1" type="number" min={1} max={65535} inputMode="numeric"
                      value={chainDialog.port || ''}
                      onChange={(e) => setChainDialog({ ...chainDialog, port: Number(e.target.value) || 0 })} />
                  </label>
                </div>
                <label className="block text-sm font-medium">用户名
                  <input className="input mt-1" value={chainDialog.username} autoComplete="off"
                    onChange={(e) => setChainDialog({ ...chainDialog, username: e.target.value })} />
                </label>
                <label className="block text-sm font-medium">密码
                  <input className="input mt-1" type="password" value={chainDialog.password} autoComplete="new-password"
                    placeholder={chainDialog.hasPassword ? '已保存，留空不修改' : '填写密码'}
                    onChange={(e) => setChainDialog({ ...chainDialog, password: e.target.value })} />
                </label>
                <label className="block text-sm font-medium">出口组名
                  <input className="input mt-1" value={chainDialog.group} placeholder="留空用节点名，如 链式出口"
                    onChange={(e) => setChainDialog({ ...chainDialog, group: e.target.value })} />
                  <span className="mt-1 block text-xs font-normal text-muted">网站规则出口里选这个组名。</span>
                </label>
                <div className="block text-sm font-medium">前置出口（dialer-proxy）
                  <div className="mt-1">
                    <TargetPicker value={targetValue(chainDialog.front || { type: 'all' })} allowAll
                      onChange={onChainFront}
                      subs={cfg.subscriptions} nodes={nodes} groups={chainGroups}
                      delays={delays} deads={deads} testing={proxies.testing} onTestNode={proxies.testNode} />
                  </div>
                  <span className="mt-1 block text-xs font-normal text-muted">国内直连不了的代理，靠这个前置跳板拨出；选「全部节点」会在策略页生成手动前置组。</span>
                </div>
                <div className="dialog-actions">
                  <button className="btn btn--primary" disabled={!chainDialog.name.trim() || !chainDialog.server.trim() || !chainDialog.port}
                    onClick={async () => {
                      const r = await fetch(chainDialog.id ? '/api/chains/' + chainDialog.id : '/api/chains', {
                        method: chainDialog.id ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(chainDialog),
                      })
                      if (!r.ok) { toast.error('链式代理保存失败'); return }
                      setChains(await r.json()); setChainDialog(null); setDirty(true)
                      toast.success('链式代理已保存，点右上角同步图标应用生效')
                    }}>保存</button>
                  <Dialog.Close className="btn">取消</Dialog.Close>
                </div>
              </div>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root open={detailSub !== null} onOpenChange={(o) => { if (!o) setDetailSubId(null) }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content className="dialog-content dialog-content--detail" onOpenAutoFocus={(e) => e.preventDefault()}>
            {detailSub && (
              <>
                <div className="detail-head">
                  <Dialog.Title className="detail-title">{detailSub.name}</Dialog.Title>
                  {nodeErr[detailSub.id] ? <span className="badge badge--warn detail-badge">异常</span> : nodes[detailSub.id] ? <span className="badge badge--accent detail-badge">正常</span> : <span className="badge detail-badge">拉取中</span>}
                  <span className="badge detail-badge">{nodes[detailSub.id] ? nodes[detailSub.id].length + ' 个节点' : '—'}</span>
                  <Dialog.Close className="detail-close" aria-label="关闭" title="关闭">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
                      strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
                  </Dialog.Close>
                </div>
                <div className="detail-actions">
                  <Dialog.Description className="detail-current">{detailSub.url}</Dialog.Description>
                  <button className="btn btn--small" disabled={refreshing === detailSub.id}
                    onClick={() => refreshSub(detailSub)}>{refreshing === detailSub.id ? '刷新中…' : '刷新订阅'}</button>
                  <button className="btn btn--small" disabled={proxies.testing[SUB_GROUP_PREFIX + detailSub.name]}
                    onClick={async () => {
                      try {
                        const r = await proxies.testGroup(SUB_GROUP_PREFIX + detailSub.name, (nodes[detailSub.id] || []).map((n) => n.name))
                        toast.success(detailSub.name + ' 测速完成：' + r.ok + '/' + r.total + ' 个节点可用')
                      } catch (e) { toast.error('测速失败：' + String((e as Error).message)) }
                    }}>
                    {proxies.testing[SUB_GROUP_PREFIX + detailSub.name] ? '测速中…' : '全部测速'}
                  </button>
                </div>
                <TrafficBar info={subInfo[detailSub.id]} />
                {!nodes[detailSub.id] && !nodeErr[detailSub.id] && <p className="mt-6 text-sm text-muted">正在拉取节点…</p>}
                <input className="input mt-2" placeholder="搜索节点，如 香港 / 09" value={detailQuery}
                  onChange={(e) => setDetailQuery(e.target.value)} aria-label="搜索节点" />
                <div className="node-scroll">
                  {(() => {
                    let budget = detailLimit
                    return detailSections.map(({ rg, ns, total }) => {
                      if (budget <= 0) return null
                      const slice = ns.slice(0, budget)
                      budget -= slice.length
                      return (
                        <div key={rg} className="mt-3 first:mt-1">
                          <h4 className="text-xs font-semibold text-muted">{rg} · {total}</h4>
                          <div className="node-grid mt-1">
                            {slice.map((n) => (
                              <NodeCard key={n.name} name={n.name}
                                meta={nodeMeta(proxies.nodes[n.name]) || n.type.toLowerCase()}
                                delay={lastDelay(proxies.nodes[n.name])} dead={isDead(proxies.nodes[n.name])}
                                testing={proxies.testing[n.name]} active={n.name === detailNowNode}
                                title={n.name + '（点卡片或延迟胶囊测速）'}
                                onClick={handleDetailTest} onTest={handleDetailTest} />
                            ))}
                          </div>
                        </div>
                      )
                    })
                  })()}
                  {nodes[detailSub.id] && detailQuery.trim() && detailTotal === 0 && (
                    <p className="mt-4 text-sm text-muted">没有匹配的节点。</p>
                  )}
                  <p className="mt-2 text-xs text-muted">点节点卡片单独测速，高亮为该订阅当前节点。</p>
                </div>
              </>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  )
}
