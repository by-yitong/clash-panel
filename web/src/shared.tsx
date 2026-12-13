import { memo, startTransition, useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from './toast'

/* ---------- shared ---------- */

export type ProxyInfo = {
  name: string
  type: string
  now?: string
  fixed?: string
  all?: string[]
  alive?: boolean
  udp?: boolean
  xudp?: boolean
  history?: { time: string; delay: number }[]
  provider?: string
}

export type ConnPick = {
  host: string
  destinationIP: string
  destinationPort: string
  rule: string
  rulePayload: string
  chains: string[]
}

export function lastDelay(p?: ProxyInfo | null): number | null {
  if (!p?.history?.length) return null
  const d = p.history[p.history.length - 1].delay
  return d > 0 ? d : null
}

/* tested but timed out (history present, delay 0) vs never tested */
export function isDead(p?: ProxyInfo | null): boolean {
  return !!p?.history?.length && p.history[p.history.length - 1].delay <= 0
}

export function BoltIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M13 2 4.5 13.5H11L9.5 22 19 10h-6.5L13 2Z" />
    </svg>
  )
}

/* Delay capsule doubles as the speed-test button when onTest is given:
   bolt (untested) / number (tested) / 超时 all click to (re)test,
   spinner while testing. One icon, no separate test button. */
export const DelayBadge = memo(function DelayBadge({ delay, testing, dead, onTest, label }: {
  delay: number | null; testing?: boolean; dead?: boolean
  onTest?: () => void; label?: string
}) {
  let cls = 'delay'
  let body: React.ReactNode
  let title: string | undefined
  if (testing) {
    cls += ' delay--testing'
    body = <span className="delay-spinner" aria-hidden="true" />
    title = '测速中'
  } else if (delay === null && dead) {
    cls += ' delay--bad'
    body = '超时'
    title = '测速超时'
  } else if (delay === null) {
    cls += ' delay--dead'
    body = <BoltIcon className="delay-bolt" />
    title = '未测速'
  } else {
    cls += ' ' + (delay < 300 ? 'delay--good' : delay < 600 ? 'delay--mid' : 'delay--bad')
    body = delay
  }
  if (!onTest) return <span className={cls} title={title}>{body}</span>
  const action = (delay === null && !dead ? '测速 ' : '重新测速 ') + (label || '')
  return (
    <span className={cls + ' delay--clickable'} role="button" tabIndex={0}
      title={testing ? title : action.trim()} aria-label={action.trim()} aria-disabled={testing || undefined}
      onClick={(e) => { e.stopPropagation(); if (!testing) onTest() }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault(); e.stopPropagation(); if (!testing) onTest()
        }
      }}
      onKeyUp={(e) => { if (e.key === ' ') { e.preventDefault(); e.stopPropagation() } }}>
      {body}
    </span>
  )
})

/* zashboard-style node mini card: name / protocol·udp / delay capsule.
   Used by group expansion, subscription detail and the exit picker. */
export const NodeCard = memo(function NodeCard({ name, meta, delay, dead, testing, active, disabled, onClick, onTest, title }: {
  name: string
  meta?: string
  delay: number | null
  dead?: boolean
  testing?: boolean
  active?: boolean
  disabled?: boolean
  onClick?: (name: string) => void
  onTest?: (name: string) => void
  title?: string
}) {
  const cls = 'node-card' + (active ? ' node-card--active' : '')
  const inner = (
    <>
      <span className="node-card-name">{name}</span>
      <span className="node-card-foot">
        <span className="node-card-meta">{meta || ''}</span>
        <DelayBadge delay={delay} testing={testing} dead={dead} label={name}
          onTest={onTest ? () => onTest(name) : undefined} />
      </span>
    </>
  )
  if (!onClick) return <div className={cls} title={title || name}>{inner}</div>
  return (
    <button type="button" className={cls} title={title || name} disabled={disabled}
      aria-pressed={active || undefined} onClick={() => onClick(name)}>{inner}</button>
  )
})

/* Render long lists in batches: first paint shows `initial` items so dialogs
   open instantly, the rest stream in during idle time. Resets when resetKey
   changes (new search / newly opened group). */
export function useIncremental(total: number, resetKey: unknown, initial = 24, step = 36): number {
  const [limit, setLimit] = useState(initial)
  useEffect(() => {
    setLimit(initial)
    if (total <= initial) return
    let cancelled = false
    let timer = 0
    const grow = () => {
      if (cancelled) return
      setLimit((l) => {
        const next = Math.min(total, l + step)
        if (next < total) timer = window.setTimeout(grow, 40)
        return next
      })
    }
    timer = window.setTimeout(grow, 60)
    return () => { cancelled = true; window.clearTimeout(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey, total])
  return Math.min(limit, total)
}

/* protocol label like zashboard: anytls / udp */
export function nodeMeta(p?: ProxyInfo | null): string {
  if (!p?.type) return ''
  const proto = p.type.toLowerCase()
  if (['selector', 'urltest', 'fallback', 'loadbalance'].includes(proto)) return '策略组'
  return proto + (p.udp ? ' / udp' : '')
}

export function fmtBytes(n: number): string {
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' kB'
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB'
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB'
}

export async function api(path: string, init?: RequestInit) {
  const r = await fetch(path, init)
  const data = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(data.error || data.message || ('HTTP ' + r.status))
  return data
}

/* proxies + providers merged; node name -> info (with delay history) */
export function useProxies(active: boolean) {
  const [groups, setGroups] = useState<ProxyInfo[]>([])
  const [nodes, setNodes] = useState<Record<string, ProxyInfo>>({})
  const [err, setErr] = useState('')
  const [testing, setTesting] = useState<Record<string, boolean>>({})

  const load = useCallback(async () => {
    try {
      const [p, prov] = await Promise.all([
        api('/api/mihomo/proxies'),
        api('/api/mihomo/providers/proxies'),
      ])
      const all: Record<string, ProxyInfo> = { ...(p.proxies || {}) }
      for (const [pname, pv] of Object.entries<any>(prov.providers || {})) {
        for (const node of pv.proxies || []) {
          const cur = all[node.name]
          const curT = cur?.history?.length ? cur.history[cur.history.length - 1].time : ''
          const newT = node.history?.length ? node.history[node.history.length - 1].time : ''
          if (!cur || newT >= curT) {
            all[node.name] = { ...node, provider: pname }
          }
        }
      }
      const gs = Object.values(all).filter(
        (x) => ['Selector', 'URLTest', 'Fallback', 'LoadBalance'].includes(x.type) && x.name !== 'GLOBAL',
      )
      const order = ['🚀 默认代理', '\u{1F4E6}', '🇭🇰 香港', '🤖 AI', '🎬 流媒体', '🎯 国内直连', '🐟 漏网之鱼']
      gs.sort((a, b) => {
        const ia = order.findIndex((o) => a.name.startsWith(o))
        const ib = order.findIndex((o) => b.name.startsWith(o))
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.name.localeCompare(b.name)
      })
      startTransition(() => { setGroups(gs); setNodes(all); setErr('') })
    } catch (e) {
      const m = String((e as Error).message)
      setErr(m)
      toast.error('读取策略组失败：' + m, { key: 'proxies-err' })
    }
  }, [])

  useEffect(() => { if (active) load() }, [active, load])

  const testNode = useCallback(async (name: string) => {
    setTesting((t) => ({ ...t, [name]: true }))
    try {
      const d = await api('/api/mihomo/delay/' + encodeURIComponent(name))
      setNodes((prev) => ({
        ...prev,
        [name]: { ...(prev[name] || { name, type: '' }), history: [{ time: new Date().toISOString(), delay: d.delay }] },
      }))
      return d.delay as number
    } catch {
      setNodes((prev) => ({
        ...prev,
        [name]: { ...(prev[name] || { name, type: '' }), history: [{ time: new Date().toISOString(), delay: 0 }] },
      }))
      return null
    } finally {
      setTesting((t) => ({ ...t, [name]: false }))
    }
  }, [])

  const testGroup = useCallback(async (name: string, members?: string[]) => {
    setTesting((t) => {
      const n = { ...t, [name]: true }
      ;(members || []).forEach((m) => { n[m] = true })
      return n
    })
    try {
      const d: Record<string, number> = await api('/api/mihomo/group-delay/' + encodeURIComponent(name))
      const now = new Date().toISOString()
      const names = members && members.length ? members : Object.keys(d)
      setNodes((prev) => {
        const next = { ...prev }
        names.forEach((m) => {
          next[m] = {
            ...(next[m] || { name: m, type: '' }),
            alive: (d[m] || 0) > 0,
            history: [{ time: now, delay: d[m] || 0 }],
          }
        })
        return next
      })
      return { ok: Object.values(d).filter((v) => v > 0).length, total: names.length }
    } finally {
      setTesting((t) => {
        const n = { ...t, [name]: false }
        ;(members || []).forEach((m) => { n[m] = false })
        return n
      })
      load()
    }
  }, [load])

  const selectNode = useCallback(async (group: string, node: string) => {
    await api('/api/mihomo/proxies/' + encodeURIComponent(group), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: node }),
    })
    /* Selector: switches. URLTest/Fallback: pins (fixed) until unfixed. */
    setGroups((gs) => gs.map((g) => (g.name === group
      ? { ...g, now: node, fixed: g.type === 'Selector' ? g.fixed : node }
      : g)))
  }, [])

  const unfixGroup = useCallback(async (group: string) => {
    await api('/api/mihomo/proxies/' + encodeURIComponent(group), { method: 'DELETE' })
    setGroups((gs) => gs.map((g) => (g.name === group ? { ...g, fixed: '' } : g)))
    await load()
  }, [load])

  return useMemo(
    () => ({ groups, nodes, err, testing, load, testNode, testGroup, selectNode, unfixGroup }),
    [groups, nodes, err, testing, load, testNode, testGroup, selectNode, unfixGroup],
  )
}

