import { useEffect, useRef, useState } from 'react'

// Lightweight right-click menu rendered at the cursor. Closes on any outside
// click, scroll, escape, or resize. `items` is [{ label, icon?, danger?, onClick }].
export default function TaskContextMenu({ x, y, items, onClose }) {
  const ref = useRef(null)
  const [pos, setPos] = useState({ left: x, top: y })

  // Keep the menu inside the viewport.
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const left = x + r.width > window.innerWidth ? Math.max(8, window.innerWidth - r.width - 8) : x
    const top = y + r.height > window.innerHeight ? Math.max(8, window.innerHeight - r.height - 8) : y
    setPos({ left, top })
  }, [x, y])

  // Keyboard: focus the first item; ↑/↓ move, Home/End jump (Esc closes, below).
  useEffect(() => { ref.current?.querySelector('[role="menuitem"]')?.focus({ preventScroll: true }) }, [])
  function onMenuKey(e) {
    const list = [...(ref.current?.querySelectorAll('[role="menuitem"]') || [])]
    if (!list.length) return
    const i = list.indexOf(document.activeElement)
    let next = null
    if (e.key === 'ArrowDown') next = list[(i + 1) % list.length]
    else if (e.key === 'ArrowUp') next = list[(i - 1 + list.length) % list.length]
    else if (e.key === 'Home') next = list[0]
    else if (e.key === 'End') next = list[list.length - 1]
    else if (e.key === 'Tab') { e.preventDefault(); onClose(); return }
    if (next) { e.preventDefault(); next.focus() }
  }

  useEffect(() => {
    const close = () => onClose()
    const onKey = e => { if (e.key === 'Escape') onClose() }
    window.addEventListener('click', close)
    window.addEventListener('resize', close)
    window.addEventListener('scroll', close, true)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  return (
    <div
      ref={ref}
      className="ctx-menu"
      role="menu"
      style={{ left: pos.left, top: pos.top }}
      onKeyDown={onMenuKey}
      onClick={e => e.stopPropagation()}
      onContextMenu={e => { e.preventDefault(); e.stopPropagation() }}
    >
      {items.map((it, i) => (
        <button
          key={i}
          type="button"
          role="menuitem"
          className={`ctx-menu-item${it.danger ? ' ctx-menu-item--danger' : ''}`}
          onClick={() => { onClose(); it.onClick?.() }}
        >
          {it.icon && <span className="ctx-menu-icon" aria-hidden="true">{it.icon}</span>}
          {it.label}
        </button>
      ))}
    </div>
  )
}
