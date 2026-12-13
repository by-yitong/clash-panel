import { memo, startTransition, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import * as Select from '@radix-ui/react-select'
import * as Dialog from '@radix-ui/react-dialog'
import { toast } from './toast'
import {
  DelayBadge, NodeCard, api, fmtBytes, isDead, lastDelay, nodeMeta, useIncremental,
  type ConnPick, type ProxyInfo, type useProxies,
} from './shared'

export { NodeCard, isDead, lastDelay, nodeMeta, useProxies } from './shared'
export type { ProxyInfo } from './shared'

/* ---------- connections ---------- */

type Conn = {
  id: string
  upload: number
  download: number
  start: string
  chains: string[]
  rule: string
  rulePayload: string
  metadata: {
    host: string; destinationIP: string; destinationPort: string
    sourceIP: string; network: string; type: string; process?: string
  }
}

function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000)
  if (s < 60) return Math.floor(s) + ' 秒前'
  if (s < 3600) return Math.floor(s / 60) + ' 分钟前'
  return Math.floor(s / 3600) + ' 小时前'
}



const ConnRow = memo(function ConnRow({ c, rate, onPick, onClose }: {
  c: Conn
  rate?: { up: number; down: number }
  onPick: (c: Conn) => void
  onClose: (id: string) => void
}) {
  const target = (c.metadata.host || c.metadata.destinationIP) + ':' + c.metadata.destinationPort
  return (
    <li className="conn-row" onClick={() => onPick(c)} title="点行配置出口">
      <div className="conn-line">
        <button type="button" className="conn-target mono"
          aria-label={'为 ' + target + ' 配置出口'}
          onClick={(e) => { e.stopPropagation(); onPick(c) }}>{target}</button>
        <span className="conn-side">{ago(c.start)}</span>
      </div>
      <div className="conn-line conn-line--muted">
        <span className="conn-meta">
          {c.metadata.type} | {c.metadata.network}
          {c.metadata.sourceIP ? ' | ' + c.metadata.sourceIP : ''}
          {c.metadata.process ? ' | ' + c.metadata.process : ''}
        </span>
        <span className="conn-side">↓ {fmtBytes(c.download)} ↑ {fmtBytes(c.upload)}</span>
      </div>
      <div className="conn-line">
        <span className="conn-chain" title={c.rule + (c.rulePayload ? ' ' + c.rulePayload : '')}>
          {[...c.chains].reverse().join(' → ')}
        </span>
        <span className="conn-side conn-rate">
          {rate && (rate.down > 0 || rate.up > 0)
            ? `↓ ${fmtBytes(rate.down)}/s ↑ ${fmtBytes(rate.up)}/s` : ''}
        </span>
        <button type="button" className="conn-close" aria-label={'关闭 ' + target} title="关闭连接"
          onClick={(e) => { e.stopPropagation(); onClose(c.id) }}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
        </button>
      </div>
    </li>
  )
}, (a, b) =>
  a.c.id === b.c.id && a.c.upload === b.c.upload && a.c.download === b.c.download &&
  a.c.rule === b.c.rule && a.c.rulePayload === b.c.rulePayload &&
  a.c.chains.join() === b.c.chains.join() &&
  a.c.metadata.host === b.c.metadata.host &&
  a.c.metadata.destinationIP === b.c.metadata.destinationIP &&
  a.rate?.up === b.rate?.up && a.rate?.down === b.rate?.down &&
  ago(a.c.start) === ago(b.c.start))

export function ConnectionsTab({ onPick }: { onPick?: (c: ConnPick) => void }) {
  const [conns, setConns] = useState<Conn[]>([])
  const [totals, setTotals] = useState({ up: 0, down: 0 })
  const [rates, setRates] = useState<Record<string, { up: number; down: number }>>({})
  const [query, setQuery] = useState('')
  const [host, setHost] = useState('all')
  const [paused, setPaused] = useState(false)
  const prev = useRef<Map<string, { up: number; down: number; t: number }>>(new Map())

  const load = useCallback(async () => {
    try {
      const d = await api('/api/mihomo/connections')
      const list: Conn[] = d.connections || []
      const now = Date.now()
      const r: Record<string, { up: number; down: number }> = {}
      const next = new Map<string, { up: number; down: number; t: number }>()
      for (const c of list) {
        const p = prev.current.get(c.id)
        if (p && now > p.t) {
          const dt = (now - p.t) / 1000
          r[c.id] = {
            up: Math.max(0, (c.upload - p.up) / dt),
            down: Math.max(0, (c.download - p.down) / dt),
          }
        }
        next.set(c.id, { up: c.upload, down: c.download, t: now })
      }
      prev.current = next
      /* poll refresh is low priority: never block typing/scrolling */
      startTransition(() => {
        setRates(r)
        setConns(list)
        setTotals({ up: d.uploadTotal || 0, down: d.downloadTotal || 0 })
      })
    } catch (e) {
      toast.error('读取连接失败：' + String((e as Error).message), { key: 'conns-err' })
    }
  }, [])

  useEffect(() => {
    load()
    if (paused) return
    const t = setInterval(() => { if (!document.hidden) load() }, 2000)
    return () => clearInterval(t)
  }, [load, paused])

  const hosts = useMemo(
    () => [...new Set(conns.map((c) => c.metadata.sourceIP))].sort(),
    [conns],
  )
  const deferredQuery = useDeferredValue(query)
  const shown = useMemo(() => conns.filter((c) => {
    if (host !== 'all' && c.metadata.sourceIP !== host) return false
    if (!deferredQuery) return true
    const q = deferredQuery.toLowerCase()
    const target = (c.metadata.host || c.metadata.destinationIP).toLowerCase()
    return target.includes(q) || c.chains.join(' ').toLowerCase().includes(q) ||
      (c.rule + ' ' + c.rulePayload).toLowerCase().includes(q)
  }), [conns, host, deferredQuery])

  const close = useCallback(async (id?: string) => {
    try {
      await api('/api/mihomo/connections' + (id ? '/' + encodeURIComponent(id) : ''), { method: 'DELETE' })
      load()
    } catch (e) { toast.error('关闭连接失败：' + String((e as Error).message)) }
  }, [load])
  const pickConn = useCallback((c: Conn) => onPick?.({
    host: c.metadata.host || '',
    destinationIP: c.metadata.destinationIP || '',
    destinationPort: c.metadata.destinationPort,
    rule: c.rule, rulePayload: c.rulePayload, chains: c.chains,
  }), [onPick])

  return (
    <div>
      {/* zashboard-style compact toolbar: segment, host filter, search, icon actions */}
      <div className="conn-toolbar">
        <span className="conn-segment" role="status">
          <span className="conn-segment-item conn-segment-item--active">活跃 ({conns.length})</span>
          <span className="conn-segment-item" title="累计流量">↓ {fmtBytes(totals.down)} ↑ {fmtBytes(totals.up)}</span>
        </span>
        <div className="conn-host">
          <Select.Root value={host} onValueChange={setHost}>
            <Select.Trigger className="select-trigger" aria-label="按主机筛选">
              <Select.Value />
              <Select.Icon>▾</Select.Icon>
            </Select.Trigger>
            <Select.Portal>
              <Select.Content className="select-content" position="popper" sideOffset={4}>
                <Select.Viewport>
                  <Select.Item className="select-item" value="all"><Select.ItemText>全部主机</Select.ItemText></Select.Item>
                  {hosts.map((h) => (
                    <Select.Item key={h} className="select-item" value={h}><Select.ItemText>{h}</Select.ItemText></Select.Item>
                  ))}
                </Select.Viewport>
              </Select.Content>
            </Select.Portal>
          </Select.Root>
        </div>
        <input className="input conn-search" placeholder="搜索域名 / 节点 / 规则" value={query}
          onChange={(e) => setQuery(e.target.value)} aria-label="搜索连接" />
        <button type="button" className="icon-btn conn-tool-btn" onClick={() => setPaused(!paused)}
          aria-label={paused ? '继续刷新' : '暂停刷新'} title={paused ? '继续刷新' : '暂停刷新'}>
          {paused ? (
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z" /></svg>
          ) : (
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" /></svg>
          )}
        </button>
        <button type="button" className="icon-btn conn-tool-btn conn-tool-btn--danger" onClick={() => close()}
          disabled={!conns.length} aria-label="关闭全部连接" title="关闭全部连接">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <circle cx="12" cy="12" r="8.5" /><path d="m9 9 6 6M15 9l-6 6" />
          </svg>
        </button>
      </div>
      {shown.length === 0 ? (
        <p className="mt-6 text-sm text-muted">{conns.length ? '没有匹配的连接。' : '当前没有活跃连接，有设备上网时会出现在这里。'}</p>
      ) : (
        <ul className="conn-list">
          {shown.map((c) => (
            <ConnRow key={c.id} c={c} rate={rates[c.id]} onPick={pickConn} onClose={close} />
          ))}
        </ul>
      )}
    </div>
  )
}

/* ---------- proxy groups (zashboard-style cards) ---------- */


const GroupCard = memo(function GroupCard({ g, alive, nowDelay, nowDead, testing, onOpen, onTest }: {
  g: ProxyInfo; alive: number; nowDelay: number | null; nowDead: boolean; testing: boolean
  onOpen: (name: string) => void; onTest: (g: ProxyInfo) => void
}) {
  const members = g.all || []
  const manual = g.type === 'Selector'
  return (
    <li className="group-card">
      <div className="group-card-head">
        <button type="button" className="group-card-main"
          onClick={() => onOpen(g.name)}
          aria-haspopup="dialog" aria-label={'查看 ' + g.name + ' 的节点'}>
          <span className="group-card-name">{g.name}</span>
          <span className="group-card-meta">
            {g.type} · {alive}/{members.length}
            {!manual && g.fixed ? ' · 已固定' : ''}
          </span>
          <span className="group-card-now">
            <svg className="group-card-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="9" /><path d="M9 12h6M13 9l3 3-3 3" />
            </svg>
            <span className="min-w-0 flex-1 truncate">{g.now || '—'}</span>
            <DelayBadge delay={nowDelay} dead={nowDead} testing={testing}
              label={g.name + ' 整组'} onTest={() => onTest(g)} />
          </span>
        </button>
      </div>
    </li>
  )
})

export function GroupsTab({ proxies }: { proxies: ReturnType<typeof useProxies> }) {
  const { groups, nodes, err, testing, testGroup, testNode, selectNode, unfixGroup, load } = proxies
  const [openGroup, setOpenGroup] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [dialogQuery, setDialogQuery] = useState('')
  const q = useDeferredValue(query).trim().toLowerCase()
  const dq = useDeferredValue(dialogQuery).trim().toLowerCase()

  const pick = useCallback(async (g: ProxyInfo, m: string) => {
    if (m === g.now) return
    try {
      await selectNode(g.name, m)
      toast.success(g.type === 'Selector'
        ? g.name + ' 已切换到 ' + m
        : g.name + ' 已固定到 ' + m + '，自动测速暂停，点「恢复自动」解除')
    } catch (e) {
      toast.error('切换失败：' + String((e as Error).message))
    }
  }, [selectNode])

  const aliveCounts = useMemo(() => {
    const m = new Map<string, number>()
    for (const g of groups) m.set(g.name, (g.all || []).filter((x) => nodes[x]?.alive).length)
    return m
  }, [groups, nodes])
  const shown = useMemo(() => groups.filter((g) => !q || g.name.toLowerCase().includes(q)
    || (g.all || []).some((m) => m.toLowerCase().includes(q))), [groups, q])
  const open = groups.find((g) => g.name === openGroup) || null
  const openMembers = useMemo(() => (open
    ? (open.all || []).filter((m) => !dq || m.toLowerCase().includes(dq))
    : []), [open, dq])
  const openManual = open?.type === 'Selector'
  const memberLimit = useIncremental(openMembers.length, openGroup + '|' + dq)
  const handleTestNode = useCallback((name: string) => { void testNode(name) }, [testNode])
  const handlePickNode = useCallback((m: string) => { if (open) void pick(open, m) }, [open, pick])
  const openGroupDialog = useCallback((name: string) => { setOpenGroup(name); setDialogQuery('') }, [])
  const handleTestGroup = useCallback(async (g: ProxyInfo) => {
    try {
      const r = await testGroup(g.name, g.all || [])
      toast.success(g.name + ' 测速完成：' + r.ok + '/' + r.total + ' 个节点可用')
    } catch (e) { toast.error('测速失败：' + String((e as Error).message)) }
  }, [testGroup])

  return (
    <div>
      <div className="flex items-center gap-2">
        <span className="badge badge--accent">{groups.length} 个策略组</span>
        <button className="btn btn--small ml-auto" onClick={load}>刷新</button>
      </div>
      <input className="input mt-2" placeholder="搜索策略组或节点，如 香港 / 09" value={query}
        onChange={(e) => setQuery(e.target.value)} aria-label="搜索策略组或节点" />
      {groups.length === 0 && !err && <p className="mt-6 text-sm text-muted">正在读取策略组…</p>}
      {groups.length > 0 && shown.length === 0 && (
        <p className="mt-6 text-sm text-muted">没有匹配「{query}」的策略组或节点。</p>
      )}
      <ul className="group-grid mt-2">
        {shown.map((g) => (
          <GroupCard key={g.name} g={g} alive={aliveCounts.get(g.name) || 0}
            nowDelay={lastDelay(nodes[g.now || ''])} nowDead={isDead(nodes[g.now || ''])}
            testing={!!testing[g.name]} onOpen={openGroupDialog} onTest={handleTestGroup} />
        ))}
      </ul>

      <Dialog.Root open={open !== null} onOpenChange={(o) => { if (!o) setOpenGroup(null) }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content className="dialog-content dialog-content--detail"
            onOpenAutoFocus={(e) => e.preventDefault()}>
            {open && (
              <>
                <div className="detail-head">
                  <Dialog.Title className="detail-title">{open.name}</Dialog.Title>
                  <span className="badge detail-badge">
                    {open.type} · {aliveCounts.get(open.name) || 0}/{(open.all || []).length}
                    {!openManual && open.fixed ? ' · 已固定' : ''}
                  </span>
                  <Dialog.Close className="detail-close" aria-label="关闭" title="关闭">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
                      strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
                  </Dialog.Close>
                </div>
                <div className="detail-actions">
                  <Dialog.Description className="detail-current">
                    当前 → {open.now || '—'}
                    {openManual ? ' · 点节点切换' : open.fixed ? ' · 已固定' : ' · 自动选最快'}
                  </Dialog.Description>
                  {!openManual && open.fixed && (
                    <button type="button" className="btn btn--small"
                      onClick={async () => {
                        try { await unfixGroup(open.name); toast.success(open.name + ' 已恢复自动测速') }
                        catch (e) { toast.error('恢复自动失败：' + String((e as Error).message)) }
                      }}>
                      恢复自动
                    </button>
                  )}
                  <button className="btn btn--small" disabled={testing[open.name]}
                    onClick={async () => {
                      try {
                        const r = await testGroup(open.name, open.all || [])
                        toast.success('测速完成：' + r.ok + '/' + r.total + ' 个节点可用，其余超时')
                      } catch (e) { toast.error('测速失败：' + String((e as Error).message)) }
                    }}>
                    {testing[open.name] ? '测速中…' : '整组测速'}
                  </button>
                </div>
                <input className="input mt-2" placeholder="搜索节点，如 香港 / 09" value={dialogQuery}
                  onChange={(e) => setDialogQuery(e.target.value)} aria-label="搜索节点" />
                <div className="node-scroll">
                  <div className="node-grid node-grid--pick">
                    {openMembers.slice(0, memberLimit).map((m) => {
                      const info = nodes[m]
                      const isNow = m === open.now
                      return (
                        <NodeCard key={m} name={m} meta={nodeMeta(info)}
                          delay={lastDelay(info)} dead={isDead(info)} active={isNow}
                          testing={testing[m]} onTest={handleTestNode}
                          title={isNow ? m + '（当前）' : (openManual ? '切换到 ' : '固定到 ') + m}
                          onClick={handlePickNode} />
                      )
                    })}
                  </div>
                  {openMembers.length === 0 && (
                    <p className="mt-4 text-sm text-muted">没有匹配的节点。</p>
                  )}
                </div>
              </>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  )
}

/* ---------- live rules ---------- */

type LiveRule = {
  index: number; type: string; payload: string; proxy: string
  extra?: { hitCount?: number; disabled?: boolean }
}

export function LiveRulesTab() {
  const [rules, setRules] = useState<LiveRule[]>([])
  const [providers, setProviders] = useState<{ name: string; behavior?: string; vehicleType?: string; ruleCount?: number; updatedAt?: string }[]>([])
  const [query, setQuery] = useState('')

  const load = useCallback(async () => {
    try {
      const [r, p] = await Promise.all([api('/api/mihomo/rules'), api('/api/mihomo/providers/rules')])
      setRules(r.rules || [])
      setProviders(Object.entries<any>(p.providers || {}).map(([name, v]) => ({ name, ...v })))
    } catch (e) {
      toast.error('读取生效规则失败：' + String((e as Error).message), { key: 'rules-err' })
    }
  }, [])
  useEffect(() => { load() }, [load])

  const deferredQuery = useDeferredValue(query)
  const shown = useMemo(() => rules.filter((r) =>
    !deferredQuery || (r.type + ' ' + r.payload + ' ' + r.proxy).toLowerCase().includes(deferredQuery.toLowerCase())),
  [rules, deferredQuery])

  return (
    <div>
      <div className="flex items-center gap-2">
        <span className="badge badge--accent">生效规则 {rules.length}</span>
        <button className="btn btn--small ml-auto" onClick={load}>刷新</button>
      </div>
      <input className="input mt-3" placeholder="搜索规则 / 域名 / 出口" value={query}
        onChange={(e) => setQuery(e.target.value)} aria-label="搜索规则" />
      {shown.length > 200 && <p className="mt-2 text-xs text-muted">共 {shown.length} 条，只显示前 200 条，用搜索缩小范围。</p>}
      <ul className="mt-2 space-y-1.5">
        {shown.slice(0, 200).map((r) => (
          <li key={r.index} className="conn-card">
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="text-xs text-muted">#{r.index + 1}</span>
              <span className="badge">{r.type}</span>
              <span className="mono min-w-0 flex-1 break-all font-medium">{r.payload || '—'}</span>
              {r.extra?.hitCount !== undefined && (
                <span className="flex-none text-xs text-muted">命中 {r.extra.hitCount}</span>
              )}
            </div>
            <p className="mt-1 text-sm text-muted">→ {r.proxy}</p>
          </li>
        ))}
      </ul>
      {providers.length > 0 && (
        <>
          <h3 className="mt-6 text-sm font-semibold">规则提供商</h3>
          <ul className="mt-2 space-y-2">
            {providers.map((p) => (
              <li key={p.name} className="conn-card">
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="font-medium">{p.name}</span>
                  <span className="badge">{p.behavior || ''}</span>
                  <span className="badge">{p.vehicleType || ''}</span>
                  {p.ruleCount !== undefined && <span className="text-xs text-muted">{p.ruleCount} 条</span>}
                </div>
                {p.updatedAt && <p className="mt-1 text-xs text-muted">更新于 {ago(p.updatedAt)}</p>}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )
}

/* ---------- logs ---------- */

type LogLine = { type: string; payload: string; at: number }

const LogRow = memo(function LogRow({ line }: { line: LogLine }) {
  return (
    <p className={'log-line log-line--' + line.type}>
      <span className="text-muted">{new Date(line.at).toLocaleTimeString('zh-CN', { hour12: false })} </span>
      {line.payload}
    </p>
  )
})

export function LogsTab() {
  const [lines, setLines] = useState<LogLine[]>([])
  const [paused, setPaused] = useState(false)
  const streamDown = useRef(false)
  const pausedRef = useRef(false)
  pausedRef.current = paused
  const boxRef = useRef<HTMLDivElement>(null)
  const buffer = useRef<LogLine[]>([])
  const stickBottom = useRef(true)

  useEffect(() => {
    const es = new EventSource('/api/mihomo/logs')
    es.onmessage = (e) => {
      if (pausedRef.current) return
      try {
        const d = JSON.parse(e.data)
        buffer.current.push({ type: d.type || 'info', payload: d.payload || '', at: Date.now() })
      } catch { /* ignore */ }
    }
    es.onerror = () => {
      streamDown.current = true
      toast.error('日志流连接中断，浏览器会自动重连', { key: 'logs-err' })
    }
    es.onopen = () => {
      if (streamDown.current) { streamDown.current = false; toast.info('日志流已重连') }
    }
    /* flush at most ~2.5x/s as a transition: a burst of log lines must not
       re-render the list (or fight scrolling) line by line */
    const flush = setInterval(() => {
      if (!buffer.current.length || document.hidden) return
      const batch = buffer.current
      buffer.current = []
      startTransition(() => setLines((prev) => [...prev, ...batch].slice(-300)))
    }, 400)
    return () => { es.close(); clearInterval(flush) }
  }, [])

  useEffect(() => {
    const el = boxRef.current
    if (el && !paused && stickBottom.current) el.scrollTop = el.scrollHeight
  }, [lines, paused])

  return (
    <div>
      <div className="flex items-center gap-1.5">
        <span className="text-sm font-semibold">日志</span>
        <span className="badge badge--accent">{paused ? '已暂停' : '实时'}</span>
        <span className="text-xs text-muted">{lines.length} 条</span>
        <span className="ml-auto flex gap-1.5">
          <button className="btn btn--small" onClick={() => setPaused(!paused)}>{paused ? '继续' : '暂停'}</button>
          <button className="btn btn--small" onClick={() => { buffer.current = []; setLines([]) }}>清空</button>
        </span>
      </div>
      <div ref={boxRef} className="log-box mt-2" role="log" aria-label="mihomo 日志"
        onScroll={(e) => {
          const el = e.currentTarget
          stickBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60
        }}>
        {lines.length === 0
          ? <p className="text-sm text-muted">等待日志…有流量经过时会出现。</p>
          : lines.map((l, i) => <LogRow key={l.at + '-' + i} line={l} />)}
      </div>
    </div>
  )
}
