import { useState, useEffect } from 'react'
import { useRouter } from '../../lib/router-compat'
import { apiFetch } from '../../lib/api-fetch'

// /oauth/authorize — the consent screen of the MCP OAuth flow (lib/oauth.js). The
// person is already signed in (AppShell's login screen comes first), sees which app
// asks and where the answer goes, and approves for *their own* account. The server
// re-checks everything on approve (server/api/oauth/authorize.js).
const PARAMS = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource']

export default function OAuthAuthorize({ currentUser }) {
  const router = useRouter()
  const [info, setInfo] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const q = {}
  for (const k of PARAMS) if (typeof router.query[k] === 'string') q[k] = router.query[k]
  const qs = new URLSearchParams(q).toString()

  useEffect(() => {
    if (!router.isReady && !qs) return
    apiFetch(`/api/oauth/authorize?${qs}`)
      .then(async r => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || 'This connection request is not valid.'); setInfo(d) })
      .catch(e => setError(e.message))
  }, [qs]) // eslint-disable-line react-hooks/exhaustive-deps

  async function decide(approve) {
    setBusy(true); setError('')
    try {
      const r = await apiFetch('/api/oauth/authorize', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...q, approve }) })
      const d = await r.json().catch(() => ({}))
      if (!r.ok || !d.redirect) { setError(d.error || 'Could not complete the connection.'); setBusy(false); return }
      window.location.assign(d.redirect)
    } catch {
      setError('Could not complete the connection.'); setBusy(false)
    }
  }

  return (
    <main className="oauth-wrap">
      <section className="section-card oauth-card">
        {error && !info ? (
          <div role="alert">
            <h1>Can’t connect</h1>
            <p className="oauth-error">{error}</p>
            <p className="oauth-hint">Go back to the app you were connecting from and start again. If it keeps failing, the link may have expired or been used already.</p>
          </div>
        ) : !info ? (
          <p className="oauth-loading" role="status"><span className="btn-spinner" aria-hidden="true" />Checking the request…</p>
        ) : (
          <>
            <h1>Connect “{info.client.name}” to the task manager?</h1>
            <p>Signed in as <strong>{currentUser?.name || info.user.name}</strong>. The app will act as you, with exactly your permissions.</p>
            <ul className="oauth-list">
              <li>Read projects, tasks, sprints, epics, the QA board and Insights you can see</li>
              <li>Create and edit tasks, change status, comment, give QA verdicts, plan sprints</li>
              <li>It cannot delete anything or change admin settings</li>
            </ul>
            <p>You will be sent back to <strong>{info.redirectHost}</strong>. Only allow this if you just started connecting from there. Not you? Sign out first. You can disconnect any time from your account menu → API tokens (MCP).</p>
            {error && <p className="oauth-error" role="alert">{error}</p>}
            <div className="oauth-actions">
              <button type="button" className="btn-ghost" disabled={busy} onClick={() => decide(false)}>Deny</button>
              <button type="button" className="btn-primary" disabled={busy} onClick={() => decide(true)}>{busy ? 'Connecting…' : 'Allow'}</button>
            </div>
          </>
        )}
      </section>
    </main>
  )
}
