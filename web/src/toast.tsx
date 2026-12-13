import { useSyncExternalStore } from 'react'

/* Global toast: the one place every success / error / info message goes.
   Stackable queue, auto-dismiss, manual close. Identical messages already
   on screen are deduped, and callers that poll (connections, logs, proxies)
   pass a key + cooldown so a persistent failure doesn't re-toast forever. */

export type ToastKind = 'success' | 'error' | 'info'
type ToastItem = { id: number; kind: ToastKind; text: string }
type ToastOpts = { key?: string; cooldownMs?: number; durationMs?: number }

let items: ToastItem[] = []
let nextId = 1
const listeners = new Set<() => void>()
const timers = new Map<number, ReturnType<typeof setTimeout>>()
const lastShown = new Map<string, number>()

function emit() {
  listeners.forEach((fn) => fn())
}

function dismiss(id: number) {
  const t = timers.get(id)
  if (t) clearTimeout(t)
  timers.delete(id)
  items = items.filter((x) => x.id !== id)
  emit()
}

function push(kind: ToastKind, text: string, opts?: ToastOpts) {
  if (!text) return
  const now = Date.now()
  if (opts?.key) {
    const last = lastShown.get(opts.key) || 0
    if (now - last < (opts.cooldownMs ?? 30000)) return
    lastShown.set(opts.key, now)
  }
  if (items.some((x) => x.kind === kind && x.text === text)) return
  const id = nextId++
  items = [...items.slice(-4), { id, kind, text }]
  const duration = opts?.durationMs ?? (kind === 'error' ? 6000 : 4500)
  timers.set(id, setTimeout(() => dismiss(id), duration))
  emit()
}

export const toast = {
  success: (text: string, opts?: ToastOpts) => push('success', text, opts),
  error: (text: string, opts?: ToastOpts) => push('error', text, opts),
  info: (text: string, opts?: ToastOpts) => push('info', text, opts),
}

function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

const ICONS: Record<ToastKind, React.ReactNode> = {
  success: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  error: <path d="M12 5v9M12 18.5v.01" />,
  info: <path d="M12 11v6M12 7.5v.01" />,
}

export function Toaster() {
  const list = useSyncExternalStore(subscribe, () => items)
  if (!list.length) return null
  return (
    <div className="toast-stack">
      {list.map((t) => (
        <div key={t.id} className={'toast-item toast-item--' + t.kind}
          role={t.kind === 'error' ? 'alert' : 'status'}
          aria-live={t.kind === 'error' ? 'assertive' : 'polite'}>
          <svg className="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            {ICONS[t.kind]}
          </svg>
          <span className="toast-text">{t.text}</span>
          <button type="button" className="toast-close" aria-label="关闭提示" title="关闭"
            onClick={() => dismiss(t.id)}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2"
              strokeLinecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6L6 18" /></svg>
          </button>
        </div>
      ))}
    </div>
  )
}
