import { useRef, useEffect, useLayoutEffect, useCallback } from 'react'

function scrollParent(el) {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY
    if ((oy === 'auto' || oy === 'scroll') && p.scrollHeight > p.clientHeight) return p
  }
  return null
}

const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

// Textarea that grows with its content up to a cap, then scrolls.
// - maxHeight: px, or a fraction of the window height when < 1 (0.6 = 60vh).
// - expanded: no cap — the whole text shows (the page/modal scrolls instead).
// - The bottom-right handle drags it taller; that size is kept while typing
//   (it never shrinks below what the person chose).
// - onOverflow(bool): told whether text is hidden behind the cap, so the caller
//   can offer an "Expand" button only when it would do something.
export default function AutoTextarea({ value, minRows = 2, maxHeight = 320, expanded = false, onOverflow, className = '', ...rest }) {
  const ref = useRef(null)
  const lastSet = useRef(0)
  const manual = useRef(0)
  const overflowed = useRef(null)

  const fit = useCallback(() => {
    const el = ref.current
    if (!el) return
    const cap = expanded ? Infinity
      : maxHeight < 1 ? Math.max(160, Math.round(window.innerHeight * maxHeight)) : maxHeight
    // Collapsing to 'auto' to measure shrinks the page for a moment, and a scrolled
    // modal/page clamps its scroll — keep the scroll positions so typing near the
    // end of a long text doesn't jump.
    const scroller = scrollParent(el)
    const top = scroller?.scrollTop
    const winY = window.scrollY
    el.style.height = 'auto'
    const content = el.scrollHeight + (el.offsetHeight - el.clientHeight)
    const h = Math.max(Math.min(content, cap), manual.current)
    el.style.height = h + 'px'
    if (scroller && scroller.scrollTop !== top) scroller.scrollTop = top
    if (window.scrollY !== winY) window.scrollTo(window.scrollX, winY)
    lastSet.current = h
    const over = content > h + 1
    el.style.overflowY = over ? 'auto' : 'hidden'
    if (over !== overflowed.current) { overflowed.current = over; onOverflow?.(over) }
  }, [expanded, maxHeight, onOverflow])

  useIsoLayoutEffect(() => { fit() }, [value, fit])

  useEffect(() => {
    window.addEventListener('resize', fit)
    return () => window.removeEventListener('resize', fit)
  }, [fit])

  // A drag on the resize handle ends with a pointerup on the textarea: keep that height.
  function onPointerUp(e) {
    const el = ref.current
    if (el && Math.abs(el.offsetHeight - lastSet.current) > 2) {
      manual.current = el.offsetHeight
      lastSet.current = el.offsetHeight
      fit()
    }
    rest.onPointerUp?.(e)
  }

  return (
    <textarea
      ref={ref}
      rows={minRows}
      value={value}
      className={('auto-textarea ' + className).trim()}
      {...rest}
      onPointerUp={onPointerUp}
    />
  )
}
