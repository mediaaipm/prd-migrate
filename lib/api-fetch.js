// Browser-only fetch wrapper.
//
// Authentication rides on the HttpOnly `prd_session` cookie, which the browser
// attaches automatically — `credentials: 'same-origin'` is only spelled out so a
// caller passing its own options can't accidentally drop it. Nothing here sends
// identity in a header any more: the server decides who you are, not the client.
//
// Identical GETs in flight at the same moment share one request. A page mounts many
// components that each read the same project config (columns, categories, epics,
// sprints, access, labels…); without this each fired its own request before the
// first answered — a browser cache cannot help a request that has not returned yet.
// Each caller gets its own clone of the response. Only *concurrent* reads share:
// once a request settles it is forgotten, and any write (non-GET) forgets every
// in-flight read, so a read issued after a write never receives pre-write data.
const inflight = new Map()

function shareable(options) {
  const method = String(options.method || 'GET').toUpperCase()
  if (method !== 'GET' || options.body != null || options.signal) return false
  // Only plain reads: custom headers / cache modes make a different request.
  return Object.keys(options).every(k => k === 'credentials')
}

export function apiFetch(url, options = {}) {
  const init = { credentials: 'same-origin', ...options }
  if (typeof window === 'undefined' || !shareable(options)) {
    if (String(options.method || 'GET').toUpperCase() !== 'GET') inflight.clear()
    return fetch(url, init)
  }
  const key = String(url)
  let shared = inflight.get(key)
  if (!shared) {
    shared = fetch(url, init)
    inflight.set(key, shared)
    const forget = () => { if (inflight.get(key) === shared) inflight.delete(key) }
    shared.then(forget, forget)
  }
  return shared.then(res => res.clone())
}
