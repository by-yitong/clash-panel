/** @type {import('tailwindcss').Config} */
export default {
  content: ['./web/index.html', './web/src/**/*.{ts,tsx}'],
  theme: { extend: {
    colors: {
      bg: 'var(--color-bg)', surface: 'var(--color-surface)', surface2: 'var(--color-surface-2)',
      ink: 'var(--color-ink)', ink2: 'var(--color-ink-2)', muted: 'var(--color-muted)',
      border: 'var(--color-border)', accent: 'var(--color-accent)', accentsoft: 'var(--color-accent-soft)',
      error: 'var(--color-error)', success: 'var(--color-success)', warning: 'var(--color-warning)',
    },
  }},
  plugins: [],
}
