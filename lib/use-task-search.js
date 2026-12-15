import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch } from './api-fetch'

// Client side of the server task search (GET /api/projects/{slug}/task-search,
// lib/task-search.js). Pages never download a whole task list to filter it: they send
// the filters and get one page back.
//
//   const { items, total, loading, hasMore, loadMore, reload } =
//     useTaskSearch(slug, { kind: 'story', open: '1', q }, { debounceMs: 250 })
//
// Empty / null params are dropped. A change of params starts over at page one (typing
// is debounced); only the newest request may set state, so a slow reply never
// overwrites a newer one. `enabled: false` pauses it (e.g. a closed panel).
export function taskSearchUrl(slug, params) {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(params || {})) {
    if (v == null || v === '' || v === false) continue
    q.set(k, Array.isArray(v) ? v.join(',') : String(v))
  }
  return `/api/projects/${encodeURIComponent(slug)}/task-search?${q}`
}

export function useTaskSearch(slug, params, { debounceMs = 0, enabled = true } = {}) {
  const [state, setState] = useState({ items: null, total: 0, nextCursor: null, scope: '', loading: false, error: '' })
  const seq = useRef(0)
  const key = JSON.stringify(params || {})

  const fetchPage = useCallback(async (cursor, append) => {
    const mine = ++seq.current
    setState(s => ({ ...s, loading: true, error: '' }))
    try {
      const res = await apiFetch(taskSearchUrl(slug, { ...JSON.parse(key), ...(cursor ? { cursor } : {}) }))
      const d = await res.json().catch(() => ({}))
      if (mine !== seq.current) return
      if (!res.ok) { setState(s => ({ ...s, loading: false, error: d.error || 'Could not load tasks.' })); return }
      setState(s => ({
        items: append && s.items ? [...s.items, ...d.items] : d.items,
        total: d.total, nextCursor: d.nextCursor, scope: d.scope || '', loading: false, error: '',
      }))
    } catch {
      if (mine === seq.current) setState(s => ({ ...s, loading: false, error: 'Could not load tasks.' }))
    }
  }, [slug, key])

  // Another project: never show the previous project's rows while the new ones load.
  useEffect(() => { seq.current++; setState({ items: null, total: 0, nextCursor: null, scope: '', loading: false, error: '' }) }, [slug])

  useEffect(() => {
    if (!slug || !enabled) return
    const t = setTimeout(() => fetchPage(null, false), debounceMs)
    return () => clearTimeout(t)
  }, [slug, enabled, fetchPage, debounceMs])

  const loadMore = useCallback(() => { if (state.nextCursor && !state.loading) fetchPage(state.nextCursor, true) }, [state.nextCursor, state.loading, fetchPage])
  const reload = useCallback(() => fetchPage(null, false), [fetchPage])
  return { ...state, hasMore: !!state.nextCursor, loadMore, reload }
}
