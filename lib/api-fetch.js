// Browser-only fetch wrapper.
//
// Authentication rides on the HttpOnly `prd_session` cookie, which the browser
// attaches automatically — `credentials: 'same-origin'` is only spelled out so a
// caller passing its own options can't accidentally drop it. Nothing here sends
// identity in a header any more: the server decides who you are, not the client.
//
// Two layers keep a page from asking the server the same thing over and over:
//
// 1. Shared in-flight GETs. A page mounts many components that each read the same
//    project config; identical GETs in flight at the same moment share one request
//    (each caller gets its own clone of the response).
// 2. A short memory of near-static reads (MEMO below: board columns, categories,
//    labels, people, access, epics, the slim project record, the slim sprint list).
//    Switching list ↔ board ↔ calendar or moving between project tabs re-mounted the
//    components that read them, and each re-read went to the server again. A repeat
//    read inside MEMO_MS is answered from memory.
//
// Both are forgotten on ANY write made through apiFetch (non-GET) and on sign-in
// (forgetReads()), so this tab never reads data older than its own last change.
// What can be up to MEMO_MS old is another person's edit to those config reads —
// the same trade the 60 s browser cache on them already makes.
const inflight = new Map()
const memo = new Map() // url → { at, res }
const MEMO_MS = 30 * 1000
const MEMO = [
  /^\/api\/projects\/[^/?]+\/(columns|categories|labels|epics)(\?|$)/,
  /^\/api\/projects\/[^/?]+\/access(\?|$)/,
  /^\/api\/projects\/[^/?]+\?slim=1$/,
  /^\/api\/projects\/[^/?]+\/sprint\?slim=1$/,
  /^\/api\/assignees(\?|$)/,
]

function shareable(options) {
  const method = String(options.method || 'GET').toUpperCase()
  if (method !== 'GET' || options.body != null || options.signal) return false
  // Only plain reads: custom headers / cache modes make a different request.
  return Object.keys(options).every(k => k === 'credentials')
}

export function forgetReads() {
  inflight.clear()
  memo.clear()
}

export function apiFetch(url, options = {}) {
  const init = { credentials: 'same-origin', ...options }
  if (typeof window === 'undefined' || !shareable(options)) {
    if (String(options.method || 'GET').toUpperCase() !== 'GET') forgetReads()
    return fetch(url, init)
  }
  const key = String(url)
  const kept = memo.get(key)
  if (kept && Date.now() - kept.at < MEMO_MS) return Promise.resolve(kept.res.clone())
  let shared = inflight.get(key)
  if (!shared) {
    shared = fetch(url, init)
    inflight.set(key, shared)
    const forget = () => { if (inflight.get(key) === shared) inflight.delete(key) }
    shared.then(res => {
      // Remember only successful reads, and only if no write happened meanwhile
      // (a write clears `inflight`, so `shared` would no longer be the entry).
      const current = inflight.get(key) === shared
      forget()
      if (current && res.ok && MEMO.some(re => re.test(key))) memo.set(key, { at: Date.now(), res: res.clone() })
    }, forget)
  }
  return shared.then(res => res.clone())
}
